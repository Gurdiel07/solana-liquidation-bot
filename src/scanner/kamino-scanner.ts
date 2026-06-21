import { Connection, PublicKey } from "@solana/web3.js";
import BigNumber from "bignumber.js";
import { createHash } from "crypto";
import { Position, Protocol, AssetAmount } from "../types";
import { IProtocolScanner } from "./protocol-scanner";
import { PROTOCOL_CONFIGS, TOKEN_MINTS } from "../config/constants";
import { createModuleLogger } from "../utils/logger";
import { getTokenPriceUsd } from "../utils/price-feed";
import {
  refreshScopePrices,
  getScopePrice,
  isScopeCacheReady,
} from "../utils/scope-feed";

const log = createModuleLogger("KAMINO");

const PROGRAM_ID = PROTOCOL_CONFIGS[Protocol.KAMINO].programId;
const MAIN_MARKET = new PublicKey("7u3HeHxYDLhnCoErrtycNokbQYbWGzLs6JSDqGAv5PfF");
const MARKETS: PublicKey[] = [
  MAIN_MARKET,
  // Secondary market shown in Kamino docs examples
  new PublicKey("DxXdAyU3kCjnyggvHmY5nAwg5cRbbmdyX3npfDMjjMek"),
];
const SF_DIVISOR = new BigNumber("1000000000000000000");

const MAX_ACCOUNTS = 8000;
const BATCH_SIZE = 100;

const OBLIGATION_DISCRIMINATOR = createHash("sha256")
  .update("account:Obligation")
  .digest()
  .subarray(0, 8);

// ─── Kamino Lend obligation layout (3344 bytes total) ───
//
// Verified empirically against mainnet accounts.
//
// discriminator(8) tag(8) last_update(16) lending_market(32) owner(32)
// deposits[8](8*136) lowest_reserve_deposit_ltv(8) deposited_value_sf(16)
// borrows[5](5*200) borrow_factor_adj_debt_sf(16) borrowed_market_value_sf(16)
// allowed_borrow_sf(16) unhealthy_borrow_sf(16)
// deposit_tiers(8) borrow_tiers(5) elevation_group(1) num_obsolete(1)
// has_debt(1) referrer(32) padding(1024)

const OBL = {
  LENDING_MARKET: 32,
  OWNER: 64,
  DEPOSITS_START: 96,
  DEPOSITED_VALUE_SF: 1192,
  BORROWS_START: 1208,
  BORROWED_MARKET_VALUE_SF: 2224,
  UNHEALTHY_BORROW_SF: 2256,
} as const;

const MAX_DEPOSITS = 8;
const DEPOSIT_SIZE = 136;
const MAX_BORROWS = 5;
const BORROW_SIZE = 200;

// Deposit entry (136 bytes):
//   deposit_reserve(32) deposited_amount(8) market_value_sf(16) padding(80)
const DEP = { RESERVE: 0, AMOUNT: 32, MARKET_VALUE_SF: 40 } as const;

// Borrow entry (200 bytes):
//   borrow_reserve(32) cum_rate_bsf(48) padding(8)
//   borrowed_amount_sf(16) market_value_sf(16) borrow_factor_adj_sf(16) padding2(64)
const BOR = { RESERVE: 0, BORROWED_SF: 88, MARKET_VALUE_SF: 104 } as const;

// Reserve layout offsets — verified empirically:
//   discriminator(8) tag(8) last_update(16) lending_market(32) farm_coll(32) farm_debt(32)
//   liquidity.mint(32) @ offset 128
//   liquidity.mint_decimals(u64) @ offset 272
//   scope_configuration.price_chain[0](u16) @ offset 5144
const RES_MINT_OFFSET = 128;
const RES_DECIMALS_OFFSET = 272;
const RES_SCOPE_CHAIN_OFFSET = 5144;
const RES_MIN_DATA_FOR_SCOPE = 5146;

interface ReserveMeta {
  address: PublicKey;
  mint: PublicKey;
  mintDecimals: number;
  scopeChainId: number;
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
  private cachedPubkeys: PublicKey[] = [];
  private lastKeyFetchAt = 0;
  private static KEY_CACHE_TTL_MS = 300_000;

  async fetchAllPositions(connection: Connection): Promise<Position[]> {
    return this.scanPositions(connection, Infinity);
  }

  async fetchLiquidatablePositions(
    connection: Connection,
    maxHealthFactor: number
  ): Promise<Position[]> {
    return this.scanPositions(connection, maxHealthFactor);
  }

  async parseOneAccount(
    address: PublicKey,
    data: Buffer,
    connection: Connection
  ): Promise<Position | null> {
    try {
      if (data.length < OBL.UNHEALTHY_BORROW_SF + 16) return null;
      const reserveSet = new Set<string>();
      const raw = this.parseObligation(address, data, reserveSet);
      if (!raw) return null;
      await this.loadReserves(connection, [...reserveSet].map((s) => new PublicKey(s)));
      return this.toPosition(raw);
    } catch {
      return null;
    }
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
          if (!info || info.data.length < RES_MINT_OFFSET + 32) continue;
          try {
            const d = info.data;
            const mint = new PublicKey(
              d.subarray(RES_MINT_OFFSET, RES_MINT_OFFSET + 32)
            );
            let mintDecimals = 6;
            let scopeChainId = 65535;
            if (d.length >= RES_MIN_DATA_FOR_SCOPE) {
              mintDecimals = Number(d.readBigUInt64LE(RES_DECIMALS_OFFSET));
              scopeChainId = d.readUInt16LE(RES_SCOPE_CHAIN_OFFSET);
            }
            this.reserveMap.set(batch[j].toBase58(), {
              address: batch[j],
              mint,
              mintDecimals,
              scopeChainId,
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
      await refreshScopePrices(connection);

      const now = Date.now();
      if (this.cachedPubkeys.length === 0 || now - this.lastKeyFetchAt >= KaminoScanner.KEY_CACHE_TTL_MS) {
        log.info(`Fetching Kamino obligation keys across ${MARKETS.length} market(s)...`);

        const stubResults = await Promise.allSettled(
          MARKETS.map(async (market) => {
            const stubs = await connection.getProgramAccounts(PROGRAM_ID, {
              filters: [
                {
                  memcmp: {
                    offset: 0,
                    bytes: OBLIGATION_DISCRIMINATOR.toString("base64"),
                    encoding: "base64",
                  },
                },
                { memcmp: { offset: OBL.LENDING_MARKET, bytes: market.toBase58() } },
              ],
              dataSlice: { offset: 0, length: 0 },
            });
            return { market, pubkeys: stubs.map((s) => s.pubkey) };
          })
        );

        const allPubkeys: PublicKey[] = [];
        for (const r of stubResults) {
          if (r.status === "fulfilled") {
            const { market, pubkeys } = r.value;
            log.info(
              `Market ${market.toBase58().slice(0, 8)}...: ${pubkeys.length} obligations`
            );
            allPubkeys.push(...pubkeys);
          } else {
            log.warn(`Kamino market scan failed: ${r.reason}`);
          }
        }

        this.cachedPubkeys = allPubkeys;
        this.lastKeyFetchAt = Date.now();
        log.info(`Key cache refreshed: ${this.cachedPubkeys.length} obligations (${Date.now() - start}ms)`);
      } else {
        log.info(`Using cached keys: ${this.cachedPubkeys.length} obligations`);
      }

      let pubkeys = [...this.cachedPubkeys];

      if (pubkeys.length === 0) return [];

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
          if (!info || info.data.length < OBL.UNHEALTHY_BORROW_SF + 16) continue;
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
      let candidates = positions.filter((p) => p.healthFactor.lte(threshold));

      if (isScopeCacheReady() && candidates.length > 0) {
        const before = candidates.length;
        candidates = candidates.filter((p) => this.passesScopeCheck(p));
        const filtered = before - candidates.length;
        if (filtered > 0) {
          log.info(
            `Scope oracle filter: removed ${filtered} false positives (${candidates.length} remain)`
          );
        }
      }

      log.info(
        `${candidates.length} liquidatable (HF ≤ ${maxHealthFactor}) out of ${positions.length} — ${Date.now() - start}ms`
      );
      return candidates;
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
      const symbol = this.mintToSymbol(mint) || "UNKNOWN";
      const priceUsd = this.getScopePriceForReserve(dep.reserve) ?? await getTokenPriceUsd(mint);
      const amount = priceUsd.gt(0) ? dep.valueUsd.div(priceUsd) : dep.rawAmount;
      if (priceUsd.gt(0)) {
        collateral.push({ mint, symbol, amount, decimals: meta?.mintDecimals ?? 6, priceUsd, valueUsd: dep.valueUsd });
      }
    }

    const debt: AssetAmount[] = [];
    for (const bor of raw.borrows) {
      const meta = this.reserveMap.get(bor.reserve.toBase58());
      const mint = meta?.mint ?? bor.reserve;
      const symbol = this.mintToSymbol(mint) || "UNKNOWN";
      const priceUsd = this.getScopePriceForReserve(bor.reserve) ?? await getTokenPriceUsd(mint);
      const amount = priceUsd.gt(0) ? bor.valueUsd.div(priceUsd) : bor.rawAmount;
      if (priceUsd.gt(0)) {
        debt.push({ mint, symbol, amount, decimals: meta?.mintDecimals ?? 6, priceUsd, valueUsd: bor.valueUsd });
      }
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

  /**
   * Filters out positions where Scope-adjusted collateral/debt ratio
   * indicates the obligation is healthy. Uses current Scope oracle prices
   * compared to the stale prices embedded in the on-chain obligation data.
   */
  private passesScopeCheck(pos: Position): boolean {
    let adjustedCollateral = new BigNumber(0);
    let adjustedDebt = new BigNumber(0);
    let scopeCoverage = 0;
    let totalEntries = 0;

    for (const dep of pos.collateral) {
      totalEntries++;
      const reserveKey = this.findReserveForMint(dep.mint);
      if (!reserveKey) {
        adjustedCollateral = adjustedCollateral.plus(dep.valueUsd);
        continue;
      }
      const meta = this.reserveMap.get(reserveKey);
      if (!meta || meta.scopeChainId === 65535) {
        adjustedCollateral = adjustedCollateral.plus(dep.valueUsd);
        continue;
      }
      const scopePrice = getScopePrice(meta.scopeChainId);
      if (!scopePrice || scopePrice.lte(0)) {
        adjustedCollateral = adjustedCollateral.plus(dep.valueUsd);
        continue;
      }

      scopeCoverage++;
      const divisor = new BigNumber(10).pow(meta.mintDecimals);
      const rawAmountTokens = dep.amount;
      if (rawAmountTokens.gt(0)) {
        adjustedCollateral = adjustedCollateral.plus(rawAmountTokens.times(scopePrice));
      } else {
        adjustedCollateral = adjustedCollateral.plus(dep.valueUsd);
      }
    }

    for (const bor of pos.debt) {
      totalEntries++;
      const reserveKey = this.findReserveForMint(bor.mint);
      if (!reserveKey) {
        adjustedDebt = adjustedDebt.plus(bor.valueUsd);
        continue;
      }
      const meta = this.reserveMap.get(reserveKey);
      if (!meta || meta.scopeChainId === 65535) {
        adjustedDebt = adjustedDebt.plus(bor.valueUsd);
        continue;
      }
      const scopePrice = getScopePrice(meta.scopeChainId);
      if (!scopePrice || scopePrice.lte(0)) {
        adjustedDebt = adjustedDebt.plus(bor.valueUsd);
        continue;
      }

      scopeCoverage++;
      const rawAmountTokens = bor.amount;
      if (rawAmountTokens.gt(0)) {
        adjustedDebt = adjustedDebt.plus(rawAmountTokens.times(scopePrice));
      } else {
        adjustedDebt = adjustedDebt.plus(bor.valueUsd);
      }
    }

    if (scopeCoverage === 0 || adjustedDebt.isZero()) return true;

    const ratio = adjustedCollateral.div(adjustedDebt);

    if (ratio.gt(1.15)) {
      log.debug(
        `Scope filter SKIP ${pos.id.slice(0, 20)}... ` +
          `staleHF=${pos.healthFactor.toFixed(4)} ` +
          `scopeRatio=${ratio.toFixed(4)} (coll=$${adjustedCollateral.toFixed(2)} debt=$${adjustedDebt.toFixed(2)})`
      );
      return false;
    }

    return true;
  }

  private getScopePriceForReserve(reserve: PublicKey): BigNumber | null {
    const meta = this.reserveMap.get(reserve.toBase58());
    if (!meta || meta.scopeChainId === 65535) return null;
    return getScopePrice(meta.scopeChainId);
  }

  private findReserveForMint(mint: PublicKey): string | null {
    const mintStr = mint.toBase58();
    for (const [key, meta] of this.reserveMap) {
      if (meta.mint.toBase58() === mintStr) return key;
    }
    return null;
  }

  private mintToSymbol(mint: PublicKey): string | null {
    const s = mint.toBase58();
    for (const [sym, addr] of Object.entries(TOKEN_MINTS)) {
      if (addr.toBase58() === s) return sym;
    }
    return null;
  }
}
