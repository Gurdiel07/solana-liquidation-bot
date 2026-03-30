import { Connection, PublicKey } from "@solana/web3.js";
import BigNumber from "bignumber.js";
import { Position, Protocol, AssetAmount } from "../types";
import { IProtocolScanner } from "./protocol-scanner";
import { PROTOCOL_CONFIGS } from "../config/constants";
import { createModuleLogger } from "../utils/logger";

const log = createModuleLogger("SOLEND");

const PROGRAM_ID = PROTOCOL_CONFIGS[Protocol.SOLEND].programId;
const MAIN_MARKET = new PublicKey("4UpD2fh7xH3VP9QQaXtsS1YY3bxzWhtfpks7FatyKvdY");
const WAD = new BigNumber("1000000000000000000");

const MAX_ACCOUNTS = 2000;
const BATCH_SIZE = 100;
const OBLIGATION_DATA_SIZE = 1300;

// ─── Solend obligation layout (SPL Token Lending Pack format) ───
//
// version(1) last_update(9) lending_market(32) owner(32)
// deposited_value(16) borrowed_value(16) allowed_borrow_value(16)
// unhealthy_borrow_value(16) deposits_len(1) borrows_len(1)
// data_flat(deposits + borrows)
//
// All u128 values are WAD-encoded (10^18) USD amounts stored little-endian.

const OBL = {
  LENDING_MARKET: 10,
  OWNER: 42,
  DEPOSITED_VALUE: 74,
  BORROWED_VALUE: 90,
  ALLOWED_BORROW: 106,
  UNHEALTHY_BORROW: 122,
} as const;

function readU128LE(buf: Buffer, offset: number): BigNumber {
  const lo = buf.readBigUInt64LE(offset);
  const hi = buf.readBigUInt64LE(offset + 8);
  return new BigNumber((BigInt(hi) * BigInt("18446744073709551616") + BigInt(lo)).toString());
}

export class SolendScanner implements IProtocolScanner {
  readonly protocol = Protocol.SOLEND;

  async fetchAllPositions(connection: Connection): Promise<Position[]> {
    return this.scanPositions(connection, Infinity);
  }

  async fetchLiquidatablePositions(
    connection: Connection,
    maxHealthFactor: number
  ): Promise<Position[]> {
    return this.scanPositions(connection, maxHealthFactor);
  }

  private async scanPositions(
    connection: Connection,
    maxHealthFactor: number
  ): Promise<Position[]> {
    const start = Date.now();

    try {
      log.info("Fetching Solend obligation keys...");
      const stubs = await connection.getProgramAccounts(PROGRAM_ID, {
        filters: [
          { dataSize: OBLIGATION_DATA_SIZE },
          { memcmp: { offset: OBL.LENDING_MARKET, bytes: MAIN_MARKET.toBase58() } },
        ],
        dataSlice: { offset: 0, length: 0 },
      });

      let pubkeys = stubs.map((s) => s.pubkey);
      log.info(`Found ${pubkeys.length} obligations (${Date.now() - start}ms)`);

      if (pubkeys.length === 0) return [];

      if (pubkeys.length > MAX_ACCOUNTS) {
        const maxOff = pubkeys.length - MAX_ACCOUNTS;
        const off = Math.floor(Math.random() * (maxOff + 1));
        log.info(`Sampling ${MAX_ACCOUNTS} of ${pubkeys.length} (offset ${off})`);
        pubkeys = pubkeys.slice(off, off + MAX_ACCOUNTS);
      }

      const positions: Position[] = [];

      for (let i = 0; i < pubkeys.length; i += BATCH_SIZE) {
        const batch = pubkeys.slice(i, i + BATCH_SIZE);
        let infos;
        try {
          infos = await connection.getMultipleAccountsInfo(batch);
        } catch (err) {
          log.error(`Batch fetch failed at offset ${i}: ${err}`);
          continue;
        }

        for (let j = 0; j < batch.length; j++) {
          const info = infos[j];
          if (!info || info.data.length < OBL.UNHEALTHY_BORROW + 16) continue;
          try {
            const pos = this.parseObligation(batch[j], info.data);
            if (pos) positions.push(pos);
          } catch {
            // skip malformed obligation
          }
        }
      }

      log.info(`Parsed ${positions.length} positions with debt`);

      if (!Number.isFinite(maxHealthFactor)) return positions;

      const threshold = new BigNumber(maxHealthFactor);
      const results = positions.filter((p) => p.healthFactor.lte(threshold));
      log.info(
        `${results.length} liquidatable (HF ≤ ${maxHealthFactor}) out of ${positions.length} — ${Date.now() - start}ms`
      );
      return results;
    } catch (err) {
      log.error(`Solend scan failed: ${err}`);
      return [];
    }
  }

  private parseObligation(pubkey: PublicKey, data: Buffer): Position | null {
    const borrowedValue = readU128LE(data, OBL.BORROWED_VALUE);
    if (borrowedValue.isZero()) return null;

    const depositedValue = readU128LE(data, OBL.DEPOSITED_VALUE);
    const unhealthyBorrow = readU128LE(data, OBL.UNHEALTHY_BORROW);
    const owner = new PublicKey(data.subarray(OBL.OWNER, OBL.OWNER + 32));

    const totalCollateralUsd = depositedValue.div(WAD);
    const totalDebtUsd = borrowedValue.div(WAD);

    if (totalCollateralUsd.lt(0.01) && totalDebtUsd.lt(0.01)) return null;

    const healthFactor = borrowedValue.gt(0)
      ? unhealthyBorrow.div(borrowedValue)
      : new BigNumber(999);

    // Synthetic entries — per-entry parsing requires reserve loading which
    // we'll implement when the Solend executor is built.
    const collateral: AssetAmount[] = totalCollateralUsd.gt(0)
      ? [{
          mint: PublicKey.default,
          symbol: "SOLEND_COLLATERAL",
          amount: totalCollateralUsd,
          decimals: 6,
          priceUsd: new BigNumber(1),
          valueUsd: totalCollateralUsd,
        }]
      : [];

    const debt: AssetAmount[] = [{
      mint: PublicKey.default,
      symbol: "SOLEND_DEBT",
      amount: totalDebtUsd,
      decimals: 6,
      priceUsd: new BigNumber(1),
      valueUsd: totalDebtUsd,
    }];

    if (collateral.length === 0) return null;

    return {
      id: `solend-${pubkey.toBase58()}`,
      protocol: Protocol.SOLEND,
      owner,
      accountAddress: pubkey,
      collateral,
      debt,
      healthFactor,
      totalCollateralUsd,
      totalDebtUsd,
      lastUpdated: Date.now(),
    };
  }
}
