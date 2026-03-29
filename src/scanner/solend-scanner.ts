import { Connection, PublicKey } from "@solana/web3.js";
import BigNumber from "bignumber.js";
import { Position, Protocol, AssetAmount } from "../types";
import { IProtocolScanner } from "./protocol-scanner";
import { PROTOCOL_CONFIGS, TOKEN_MINTS } from "../config/constants";
import { createModuleLogger } from "../utils/logger";
import { getTokenPriceUsd } from "../utils/price-feed";

const log = createModuleLogger("SOLEND");

const PROGRAM_ID = PROTOCOL_CONFIGS[Protocol.SOLEND].programId;
const MAIN_MARKET = new PublicKey("4UpD2fh7xH3VP9QQaXtsS1YY3bxzWhtfpks7FatyKvdY");
const WAD = new BigNumber("1000000000000000000");

const MAX_ACCOUNTS = 2000;
const BATCH_SIZE = 100;
const OBLIGATION_DATA_SIZE = 2302;

// ─── Solend obligation layout (SPL Token Lending v2 Pack format) ───
//
// Byte offsets derived from the Solend program's Pack impl:
//   version(1) last_update(9) lending_market(32) owner(32)
//   deposited_value(16) borrowed_value(16) borrowed_value_upper_bound(16)
//   allowed_borrow_value(16) unhealthy_borrow_value(16)
//   super_unhealthy_borrow_value(16) borrowing_isolated(1) closeable(1)
//   num_deposits(1) num_borrows(1) _padding(128)
//   data_flat(10*88 + 10*112 = 2000)

const OBL = {
  LENDING_MARKET: 10,
  OWNER: 42,
  DEPOSITED_VALUE: 74,
  BORROWED_VALUE: 90,
  UNHEALTHY_BORROW: 138,
  NUM_DEPOSITS: 172,
  NUM_BORROWS: 173,
  DATA_START: 302,
} as const;

const DEPOSIT_SIZE = 88;
const BORROW_SIZE = 112;
const MAX_RESERVES = 10;
const BORROWS_OFFSET = OBL.DATA_START + MAX_RESERVES * DEPOSIT_SIZE;

// Within a deposit entry (88 bytes):
//   deposit_reserve(32) deposited_amount(8) market_value(16) _pad(32)
const DEP = { RESERVE: 0, AMOUNT: 32, MARKET_VALUE: 40 } as const;

// Within a borrow entry (112 bytes):
//   borrow_reserve(32) cum_rate(16) borrowed_wads(16) market_value(16) _pad(32)
const BOR = { RESERVE: 0, BORROWED_WADS: 48, MARKET_VALUE: 64 } as const;

// Reserve layout (for mint resolution):
//   version(1) last_update(9) lending_market(32) liquidity.mint(32) liquidity.decimals(1)
const RES = { MINT: 42, DECIMALS: 74 } as const;

interface ReserveMeta {
  address: PublicKey;
  mint: PublicKey;
  decimals: number;
}

function readU128LE(buf: Buffer, offset: number): BigNumber {
  const lo = buf.readBigUInt64LE(offset);
  const hi = buf.readBigUInt64LE(offset + 8);
  return new BigNumber((BigInt(hi) * BigInt("18446744073709551616") + BigInt(lo)).toString());
}

export class SolendScanner implements IProtocolScanner {
  readonly protocol = Protocol.SOLEND;
  private reserveMap = new Map<string, ReserveMeta>();
  private reservesLoaded = false;

  async fetchAllPositions(connection: Connection): Promise<Position[]> {
    return this.scanPositions(connection, Infinity);
  }

  async fetchLiquidatablePositions(
    connection: Connection,
    maxHealthFactor: number
  ): Promise<Position[]> {
    return this.scanPositions(connection, maxHealthFactor);
  }

  private async loadReserves(
    connection: Connection,
    reserveAddresses: PublicKey[]
  ): Promise<void> {
    const toFetch = reserveAddresses.filter(
      (a) => !this.reserveMap.has(a.toBase58())
    );
    if (toFetch.length === 0) return;

    for (let i = 0; i < toFetch.length; i += BATCH_SIZE) {
      const batch = toFetch.slice(i, i + BATCH_SIZE);
      try {
        const infos = await connection.getMultipleAccountsInfo(batch);
        for (let j = 0; j < batch.length; j++) {
          const info = infos[j];
          if (!info || info.data.length < 75) continue;
          try {
            const mint = new PublicKey(info.data.subarray(RES.MINT, RES.MINT + 32));
            const decimals = info.data[RES.DECIMALS];
            this.reserveMap.set(batch[j].toBase58(), {
              address: batch[j],
              mint,
              decimals,
            });
          } catch {
            // skip malformed reserve
          }
        }
      } catch (err) {
        log.warn(`Reserve batch fetch failed: ${err}`);
      }
    }

    if (!this.reservesLoaded) {
      log.info(`Loaded ${this.reserveMap.size} reserves`);
      this.reservesLoaded = true;
    }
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

      if (pubkeys.length === 0) {
        log.warn(
          `No obligations found for market ${MAIN_MARKET.toBase58().slice(0, 8)}... ` +
          `— verify MAIN_MARKET address is correct`
        );
        return [];
      }

      if (pubkeys.length > MAX_ACCOUNTS) {
        const maxOff = pubkeys.length - MAX_ACCOUNTS;
        const off = Math.floor(Math.random() * (maxOff + 1));
        log.info(`Sampling ${MAX_ACCOUNTS} of ${pubkeys.length} (offset ${off})`);
        pubkeys = pubkeys.slice(off, off + MAX_ACCOUNTS);
      }

      const reserveSet = new Set<string>();
      const rawPositions: Array<{
        pubkey: PublicKey;
        owner: PublicKey;
        healthFactor: BigNumber;
        totalCollateralUsd: BigNumber;
        totalDebtUsd: BigNumber;
        deposits: Array<{ reserve: PublicKey; valueUsd: BigNumber; rawAmount: BigNumber }>;
        borrows: Array<{ reserve: PublicKey; valueUsd: BigNumber; rawAmount: BigNumber }>;
      }> = [];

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
          if (!info || info.data.length < OBLIGATION_DATA_SIZE) continue;
          try {
            const parsed = this.parseObligation(batch[j], info.data, reserveSet);
            if (parsed) rawPositions.push(parsed);
          } catch {
            // skip malformed obligation
          }
        }
      }

      log.info(`Parsed ${rawPositions.length} obligations with debt`);

      await this.loadReserves(
        connection,
        [...reserveSet].map((s) => new PublicKey(s))
      );

      const positions: Position[] = [];
      for (const raw of rawPositions) {
        const pos = await this.toPosition(raw);
        if (pos) positions.push(pos);
      }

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

  private parseObligation(
    pubkey: PublicKey,
    data: Buffer,
    reserveSet: Set<string>
  ) {
    const borrowedValue = readU128LE(data, OBL.BORROWED_VALUE);
    if (borrowedValue.isZero()) return null;

    const depositedValue = readU128LE(data, OBL.DEPOSITED_VALUE);
    const unhealthyBorrow = readU128LE(data, OBL.UNHEALTHY_BORROW);
    const owner = new PublicKey(data.subarray(OBL.OWNER, OBL.OWNER + 32));

    const totalCollateralUsd = depositedValue.div(WAD);
    const totalDebtUsd = borrowedValue.div(WAD);
    const healthFactor = borrowedValue.gt(0)
      ? unhealthyBorrow.div(borrowedValue)
      : new BigNumber(999);

    const numDeposits = Math.min(data[OBL.NUM_DEPOSITS], MAX_RESERVES);
    const numBorrows = Math.min(data[OBL.NUM_BORROWS], MAX_RESERVES);

    const deposits: Array<{ reserve: PublicKey; valueUsd: BigNumber; rawAmount: BigNumber }> = [];
    for (let d = 0; d < numDeposits; d++) {
      const base = OBL.DATA_START + d * DEPOSIT_SIZE;
      const reservePk = new PublicKey(data.subarray(base + DEP.RESERVE, base + DEP.RESERVE + 32));
      const marketValue = readU128LE(data, base + DEP.MARKET_VALUE);
      if (marketValue.isZero()) continue;
      const rawAmount = new BigNumber(data.readBigUInt64LE(base + DEP.AMOUNT).toString());
      reserveSet.add(reservePk.toBase58());
      deposits.push({ reserve: reservePk, valueUsd: marketValue.div(WAD), rawAmount });
    }

    const borrows: Array<{ reserve: PublicKey; valueUsd: BigNumber; rawAmount: BigNumber }> = [];
    for (let b = 0; b < numBorrows; b++) {
      const base = BORROWS_OFFSET + b * BORROW_SIZE;
      const reservePk = new PublicKey(data.subarray(base + BOR.RESERVE, base + BOR.RESERVE + 32));
      const marketValue = readU128LE(data, base + BOR.MARKET_VALUE);
      if (marketValue.isZero()) continue;
      const rawAmount = readU128LE(data, base + BOR.BORROWED_WADS).div(WAD);
      reserveSet.add(reservePk.toBase58());
      borrows.push({ reserve: reservePk, valueUsd: marketValue.div(WAD), rawAmount });
    }

    if (deposits.length === 0 || borrows.length === 0) return null;

    return { pubkey, owner, healthFactor, totalCollateralUsd, totalDebtUsd, deposits, borrows };
  }

  private async toPosition(raw: {
    pubkey: PublicKey;
    owner: PublicKey;
    healthFactor: BigNumber;
    totalCollateralUsd: BigNumber;
    totalDebtUsd: BigNumber;
    deposits: Array<{ reserve: PublicKey; valueUsd: BigNumber; rawAmount: BigNumber }>;
    borrows: Array<{ reserve: PublicKey; valueUsd: BigNumber; rawAmount: BigNumber }>;
  }): Promise<Position | null> {
    const collateral: AssetAmount[] = [];
    for (const dep of raw.deposits) {
      const meta = this.reserveMap.get(dep.reserve.toBase58());
      const mint = meta?.mint ?? dep.reserve;
      const decimals = meta?.decimals ?? 6;
      const symbol = this.mintToSymbol(mint) || "UNKNOWN";
      const priceUsd = await getTokenPriceUsd(mint);
      const amount = priceUsd.gt(0) ? dep.valueUsd.div(priceUsd) : dep.rawAmount;
      collateral.push({ mint, symbol, amount, decimals, priceUsd, valueUsd: dep.valueUsd });
    }

    const debt: AssetAmount[] = [];
    for (const bor of raw.borrows) {
      const meta = this.reserveMap.get(bor.reserve.toBase58());
      const mint = meta?.mint ?? bor.reserve;
      const decimals = meta?.decimals ?? 6;
      const symbol = this.mintToSymbol(mint) || "UNKNOWN";
      const priceUsd = await getTokenPriceUsd(mint);
      const amount = priceUsd.gt(0) ? bor.valueUsd.div(priceUsd) : bor.rawAmount;
      debt.push({ mint, symbol, amount, decimals, priceUsd, valueUsd: bor.valueUsd });
    }

    if (debt.length === 0 || collateral.length === 0) return null;

    return {
      id: `solend-${raw.pubkey.toBase58()}`,
      protocol: Protocol.SOLEND,
      owner: raw.owner,
      accountAddress: raw.pubkey,
      collateral,
      debt,
      healthFactor: raw.healthFactor,
      totalCollateralUsd: raw.totalCollateralUsd,
      totalDebtUsd: raw.totalDebtUsd,
      lastUpdated: Date.now(),
    };
  }

  private mintToSymbol(mint: PublicKey): string | null {
    const s = mint.toBase58();
    for (const [sym, addr] of Object.entries(TOKEN_MINTS)) {
      if (addr.toBase58() === s) return sym;
    }
    return null;
  }
}
