import { Connection, PublicKey } from "@solana/web3.js";
import BigNumber from "bignumber.js";
import { createHash } from "crypto";
import { Position, Protocol, AssetAmount } from "../types";
import { IProtocolScanner } from "./protocol-scanner";
import { PROTOCOL_CONFIGS, TOKEN_MINTS } from "../config/constants";
import { createModuleLogger } from "../utils/logger";
import { getTokenPriceUsd } from "../utils/price-feed";

const log = createModuleLogger("KAMINO");

const PROGRAM_ID = PROTOCOL_CONFIGS[Protocol.KAMINO].programId;
const MAIN_MARKET = new PublicKey("7u3HeHxYDLhnCoErrtycNokbQYbWGzLs6JSDqGAv5PfF");
const SF_DIVISOR = new BigNumber("1000000000000000000"); // 10^18 scale factor

const MAX_ACCOUNTS = 2000;
const BATCH_SIZE = 100;

const OBLIGATION_DISCRIMINATOR = createHash("sha256")
  .update("account:Obligation")
  .digest()
  .subarray(0, 8);

// ─── Kamino Lend (klend) obligation layout ───
//
// Anchor zero_copy + repr(C). Offsets include 8-byte discriminator prefix.
//
// discriminator(8) tag(8) last_update(32) lending_market(32) owner(32)
// deposits[8](8*312=2496) lowest_reserve_deposit_ltv(8) deposited_value_sf(16)
// borrows[5](5*392=1960) borrow_factor_adj_debt_sf(16) borrowed_market_value_sf(16)
// allowed_borrow_sf(16) unhealthy_borrow_sf(16)
// deposit_tiers(8) borrow_tiers(5) elevation_group(1)
// num_obsolete(1) has_debt(1) referrer(32) padding(1008)

const OBL = {
  LENDING_MARKET: 48,
  OWNER: 80,
  DEPOSITS_START: 112,
  DEPOSITED_VALUE_SF: 2616,
  BORROWS_START: 2632,
  BORROWED_MARKET_VALUE_SF: 4608,
  UNHEALTHY_BORROW_SF: 4640,
  HAS_DEBT: 4671,
} as const;

const MAX_DEPOSITS = 8;
const DEPOSIT_SIZE = 312;
const MAX_BORROWS = 5;
const BORROW_SIZE = 392;

// Within a deposit entry (312 bytes, zero_copy repr(C)):
//   deposit_reserve(32) deposited_amount(8) market_value_sf(16) padding(256)
const DEP = { RESERVE: 0, AMOUNT: 32, MARKET_VALUE_SF: 40 } as const;

// Within a borrow entry (392 bytes):
//   borrow_reserve(32) cum_rate_bsf(48) padding(8)
//   borrowed_amount_sf(16) market_value_sf(16) borrow_factor_adj_sf(16) padding2(256)
const BOR = { RESERVE: 0, BORROWED_SF: 88, MARKET_VALUE_SF: 104 } as const;

// Reserve layout for mint resolution:
//   discriminator(8) tag(8) last_update(32) lending_market(32) farm_coll(32) farm_debt(32)
//   liquidity: mint(32) supply_vault(32) fee_vault(32) available(8) borrowed_sf(16)
//              market_price_sf(16) ts(8) mint_decimals(8)
const RES = { MINT: 144, DECIMALS: 288 } as const;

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

function isEmptyPubkey(pk: PublicKey): boolean {
  return pk.equals(PublicKey.default);
}

export class KaminoScanner implements IProtocolScanner {
  readonly protocol = Protocol.KAMINO;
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
          if (!info || info.data.length < RES.DECIMALS + 8) continue;
          try {
            const mint = new PublicKey(info.data.subarray(RES.MINT, RES.MINT + 32));
            const decimals = Number(info.data.readBigUInt64LE(RES.DECIMALS));
            this.reserveMap.set(batch[j].toBase58(), {
              address: batch[j],
              mint,
              decimals: Math.min(decimals, 18),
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
      log.info("Fetching Kamino obligation keys...");
      const stubs = await connection.getProgramAccounts(PROGRAM_ID, {
        filters: [
          {
            memcmp: {
              offset: 0,
              bytes: OBLIGATION_DISCRIMINATOR.toString("base64"),
              encoding: "base64",
            },
          },
          { memcmp: { offset: OBL.LENDING_MARKET, bytes: MAIN_MARKET.toBase58() } },
        ],
        dataSlice: { offset: 0, length: 0 },
      });

      let pubkeys = stubs.map((s) => s.pubkey);
      log.info(`Found ${pubkeys.length} obligations (${Date.now() - start}ms)`);

      if (pubkeys.length === 0) {
        log.warn(
          `No obligations found for market ${MAIN_MARKET.toBase58().slice(0, 8)}... ` +
          `— verify MAIN_MARKET and PROGRAM_ID are correct`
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
          if (!info || info.data.length < OBL.HAS_DEBT + 1) continue;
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
      log.error(`Kamino scan failed: ${err}`);
      return [];
    }
  }

  private parseObligation(
    pubkey: PublicKey,
    data: Buffer,
    reserveSet: Set<string>
  ) {
    const hasDebt = data[OBL.HAS_DEBT];
    if (!hasDebt) return null;

    const borrowedMarketValue = readU128LE(data, OBL.BORROWED_MARKET_VALUE_SF);
    if (borrowedMarketValue.isZero()) return null;

    const depositedValue = readU128LE(data, OBL.DEPOSITED_VALUE_SF);
    const unhealthyBorrow = readU128LE(data, OBL.UNHEALTHY_BORROW_SF);
    const owner = new PublicKey(data.subarray(OBL.OWNER, OBL.OWNER + 32));

    const totalCollateralUsd = depositedValue.div(SF_DIVISOR);
    const totalDebtUsd = borrowedMarketValue.div(SF_DIVISOR);
    const healthFactor = borrowedMarketValue.gt(0)
      ? unhealthyBorrow.div(borrowedMarketValue)
      : new BigNumber(999);

    const deposits: Array<{ reserve: PublicKey; valueUsd: BigNumber; rawAmount: BigNumber }> = [];
    for (let d = 0; d < MAX_DEPOSITS; d++) {
      const base = OBL.DEPOSITS_START + d * DEPOSIT_SIZE;
      if (base + DEPOSIT_SIZE > data.length) break;
      const reservePk = new PublicKey(data.subarray(base + DEP.RESERVE, base + DEP.RESERVE + 32));
      if (isEmptyPubkey(reservePk)) continue;
      const marketValueSf = readU128LE(data, base + DEP.MARKET_VALUE_SF);
      if (marketValueSf.isZero()) continue;
      const rawAmount = new BigNumber(data.readBigUInt64LE(base + DEP.AMOUNT).toString());
      reserveSet.add(reservePk.toBase58());
      deposits.push({ reserve: reservePk, valueUsd: marketValueSf.div(SF_DIVISOR), rawAmount });
    }

    const borrows: Array<{ reserve: PublicKey; valueUsd: BigNumber; rawAmount: BigNumber }> = [];
    for (let b = 0; b < MAX_BORROWS; b++) {
      const base = OBL.BORROWS_START + b * BORROW_SIZE;
      if (base + BORROW_SIZE > data.length) break;
      const reservePk = new PublicKey(data.subarray(base + BOR.RESERVE, base + BOR.RESERVE + 32));
      if (isEmptyPubkey(reservePk)) continue;
      const marketValueSf = readU128LE(data, base + BOR.MARKET_VALUE_SF);
      if (marketValueSf.isZero()) continue;
      const rawAmount = readU128LE(data, base + BOR.BORROWED_SF).div(SF_DIVISOR);
      reserveSet.add(reservePk.toBase58());
      borrows.push({ reserve: reservePk, valueUsd: marketValueSf.div(SF_DIVISOR), rawAmount });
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
      id: `kamino-${raw.pubkey.toBase58()}`,
      protocol: Protocol.KAMINO,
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
