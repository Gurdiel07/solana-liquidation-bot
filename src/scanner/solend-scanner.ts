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

const MAX_ACCOUNTS = 4000;
const BATCH_SIZE = 100;
const OBLIGATION_DATA_SIZE = 1300;

// ─── Solend obligation layout (SPL Token Lending Pack format) ───
//
// version(1) last_update_slot(8) last_update_stale(1) lending_market(32) owner(32)
// deposited_value(16) borrowed_value(16) allowed_borrow_value(16)
// unhealthy_borrow_value(16) padding(64) deposits_len(1) borrows_len(1)
// data_flat(deposits + borrows)
//
// Empirically verified: 64-byte padding sits between unhealthy_borrow_value and deposits_len.

const OBL = {
  LENDING_MARKET: 10,
  OWNER: 42,
  DEPOSITED_VALUE: 74,
  BORROWED_VALUE: 90,
  ALLOWED_BORROW: 106,
  UNHEALTHY_BORROW: 122,
  DEPOSITS_LEN: 202,
  BORROWS_LEN: 203,
  DATA_FLAT: 204,
} as const;

const DEPOSIT_SIZE = 80;
const BORROW_SIZE = 112;

// Deposit entry (80 bytes):
//   deposit_reserve(32) deposited_amount(u64,8) market_value(u128,16) padding(24)
const DEP = { RESERVE: 0, AMOUNT: 32, MARKET_VALUE: 40 } as const;

// Borrow entry (112 bytes):
//   borrow_reserve(32) cum_borrow_rate_wads(u128,16) borrowed_amount_wads(u128,16) market_value(u128,16) padding(32)
const BOR = { RESERVE: 0, BORROWED_WADS: 48, MARKET_VALUE: 64 } as const;

// ─── Solend reserve layout offsets (SPL Token Lending Pack, single oracle) ───
//
// Empirically verified: reserve accounts are exactly 619 bytes.
//
// version(1) last_update(9) lending_market(32)
// liquidity: mint(32@42) decimals(1@74) supply_vault(32@75)
//            fee_receiver(32@107) oracle(32@139)
//            available_amount(u64@171) borrowed_wads(u128@179) cum_rate_wads(u128@195) market_price(u128@211)
// collateral: mint(32@227) total_supply(u64@259) supply_vault(32@267)
// config: ...@299
const RESERVE_DATA_SIZE = 619;

const RES = {
  LENDING_MARKET: 10,
  LIQ_MINT: 42,
  LIQ_DECIMALS: 74,
  LIQ_SUPPLY_VAULT: 75,
  LIQ_FEE_RECEIVER: 107,
  COLL_MINT: 227,
  COLL_SUPPLY_VAULT: 267,
  MIN_DATA_LEN: 299,
} as const;

interface SolendReserveMeta {
  address: PublicKey;
  liquidityMint: PublicKey;
  liquidityMintDecimals: number;
  liquiditySupplyVault: PublicKey;
  liquidityFeeReceiver: PublicKey;
  collateralMint: PublicKey;
  collateralSupplyVault: PublicKey;
}

function readU128LE(buf: Buffer, offset: number): BigNumber {
  const lo = buf.readBigUInt64LE(offset);
  const hi = buf.readBigUInt64LE(offset + 8);
  return new BigNumber((BigInt(hi) * BigInt("18446744073709551616") + BigInt(lo)).toString());
}

function isEmptyPubkey(pk: PublicKey): boolean {
  return pk.equals(PublicKey.default);
}

export class SolendScanner implements IProtocolScanner {
  readonly protocol = Protocol.SOLEND;
  private reserveMap = new Map<string, SolendReserveMeta>();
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
      if (data.length < OBL.DATA_FLAT) return null;
      const reserveSet = new Set<string>();
      const raw = this.parseObligation(address, data, reserveSet);
      if (!raw) return null;
      await this.loadReserves(connection, [...reserveSet].map((s) => new PublicKey(s)));
      return this.toPosition(raw);
    } catch {
      return null;
    }
  }

  getReserveMap(): ReadonlyMap<string, SolendReserveMeta> {
    return this.reserveMap;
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
          if (!info || info.data.length < RES.MIN_DATA_LEN) continue;
          try {
            const meta = this.parseReserve(batch[j], info.data);
            if (meta) this.reserveMap.set(batch[j].toBase58(), meta);
          } catch {
            // skip malformed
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

  private parseReserve(pubkey: PublicKey, data: Buffer): SolendReserveMeta | null {
    const liquidityMint = new PublicKey(
      data.subarray(RES.LIQ_MINT, RES.LIQ_MINT + 32)
    );
    if (isEmptyPubkey(liquidityMint)) return null;

    const liquidityMintDecimals = data[RES.LIQ_DECIMALS];
    const liquiditySupplyVault = new PublicKey(
      data.subarray(RES.LIQ_SUPPLY_VAULT, RES.LIQ_SUPPLY_VAULT + 32)
    );
    const liquidityFeeReceiver = new PublicKey(
      data.subarray(RES.LIQ_FEE_RECEIVER, RES.LIQ_FEE_RECEIVER + 32)
    );
    const collateralMint = new PublicKey(
      data.subarray(RES.COLL_MINT, RES.COLL_MINT + 32)
    );
    const collateralSupplyVault = new PublicKey(
      data.subarray(RES.COLL_SUPPLY_VAULT, RES.COLL_SUPPLY_VAULT + 32)
    );

    if (isEmptyPubkey(collateralMint)) return null;

    return {
      address: pubkey,
      liquidityMint,
      liquidityMintDecimals,
      liquiditySupplyVault,
      liquidityFeeReceiver,
      collateralMint,
      collateralSupplyVault,
    };
  }

  private async scanPositions(
    connection: Connection,
    maxHealthFactor: number
  ): Promise<Position[]> {
    const start = Date.now();

    try {
      const now = Date.now();
      if (this.cachedPubkeys.length === 0 || now - this.lastKeyFetchAt >= SolendScanner.KEY_CACHE_TTL_MS) {
        log.info("Fetching Solend obligation keys...");
        const stubs = await connection.getProgramAccounts(PROGRAM_ID, {
          filters: [
            { dataSize: OBLIGATION_DATA_SIZE },
            { memcmp: { offset: OBL.LENDING_MARKET, bytes: MAIN_MARKET.toBase58() } },
          ],
          dataSlice: { offset: 0, length: 0 },
        });

        this.cachedPubkeys = stubs.map((s) => s.pubkey);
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
        deposits: Array<{ reserve: PublicKey; amount: BigNumber; valueUsd: BigNumber }>;
        borrows: Array<{ reserve: PublicKey; amountWads: BigNumber; valueUsd: BigNumber }>;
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
          if (!info || info.data.length < OBL.DATA_FLAT) continue;
          try {
            const parsed = this.parseObligation(batch[j], info.data, reserveSet);
            if (parsed) rawPositions.push(parsed);
          } catch {
            // skip malformed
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
    if (totalCollateralUsd.lt(0.01) && totalDebtUsd.lt(0.01)) return null;

    const MAX_SANE = new BigNumber("500000000");
    if (totalDebtUsd.gt(MAX_SANE) || totalCollateralUsd.gt(MAX_SANE)) return null;

    const healthFactor = borrowedValue.gt(0)
      ? unhealthyBorrow.div(borrowedValue)
      : new BigNumber(999);

    const deposits: Array<{ reserve: PublicKey; amount: BigNumber; valueUsd: BigNumber }> = [];
    const borrows: Array<{ reserve: PublicKey; amountWads: BigNumber; valueUsd: BigNumber }> = [];

    if (data.length >= OBL.DATA_FLAT + DEPOSIT_SIZE) {
      const depositsLen = data[OBL.DEPOSITS_LEN];
      const borrowsLen = data[OBL.BORROWS_LEN];

      if (depositsLen <= 10 && borrowsLen <= 10) {
        for (let d = 0; d < depositsLen; d++) {
          const base = OBL.DATA_FLAT + d * DEPOSIT_SIZE;
          if (base + DEPOSIT_SIZE > data.length) break;
          const reservePk = new PublicKey(data.subarray(base + DEP.RESERVE, base + DEP.RESERVE + 32));
          if (isEmptyPubkey(reservePk)) continue;
          const amount = new BigNumber(data.readBigUInt64LE(base + DEP.AMOUNT).toString());
          const marketValue = readU128LE(data, base + DEP.MARKET_VALUE);
          if (marketValue.isZero() && amount.isZero()) continue;
          reserveSet.add(reservePk.toBase58());
          deposits.push({ reserve: reservePk, amount, valueUsd: marketValue.div(WAD) });
        }

        const borrowsStart = OBL.DATA_FLAT + depositsLen * DEPOSIT_SIZE;
        for (let b = 0; b < borrowsLen; b++) {
          const base = borrowsStart + b * BORROW_SIZE;
          if (base + BORROW_SIZE > data.length) break;
          const reservePk = new PublicKey(data.subarray(base + BOR.RESERVE, base + BOR.RESERVE + 32));
          if (isEmptyPubkey(reservePk)) continue;
          const amountWads = readU128LE(data, base + BOR.BORROWED_WADS);
          const marketValue = readU128LE(data, base + BOR.MARKET_VALUE);
          if (marketValue.isZero() && amountWads.isZero()) continue;
          reserveSet.add(reservePk.toBase58());
          borrows.push({ reserve: reservePk, amountWads, valueUsd: marketValue.div(WAD) });
        }
      }
    }

    return { pubkey, owner, healthFactor, totalCollateralUsd, totalDebtUsd, deposits, borrows };
  }

  private async toPosition(raw: {
    pubkey: PublicKey;
    owner: PublicKey;
    healthFactor: BigNumber;
    totalCollateralUsd: BigNumber;
    totalDebtUsd: BigNumber;
    deposits: Array<{ reserve: PublicKey; amount: BigNumber; valueUsd: BigNumber }>;
    borrows: Array<{ reserve: PublicKey; amountWads: BigNumber; valueUsd: BigNumber }>;
  }): Promise<Position | null> {
    let collateral: AssetAmount[] = [];
    let debt: AssetAmount[] = [];

    // Try per-entry resolution first
    for (const dep of raw.deposits) {
      const meta = this.reserveMap.get(dep.reserve.toBase58());
      const mint = meta?.liquidityMint ?? dep.reserve;
      const symbol = this.mintToSymbol(mint) || "UNKNOWN";
      const decimals = meta?.liquidityMintDecimals ?? 6;
      const priceUsd = await getTokenPriceUsd(mint);
      const amount = priceUsd.gt(0)
        ? dep.valueUsd.div(priceUsd)
        : dep.amount.div(new BigNumber(10).pow(decimals));
      if (priceUsd.gt(0)) {
        collateral.push({ mint, symbol, amount, decimals, priceUsd, valueUsd: dep.valueUsd });
      }
    }

    for (const bor of raw.borrows) {
      const meta = this.reserveMap.get(bor.reserve.toBase58());
      const mint = meta?.liquidityMint ?? bor.reserve;
      const symbol = this.mintToSymbol(mint) || "UNKNOWN";
      const decimals = meta?.liquidityMintDecimals ?? 6;
      const priceUsd = await getTokenPriceUsd(mint);
      const amount = priceUsd.gt(0)
        ? bor.valueUsd.div(priceUsd)
        : bor.amountWads.div(WAD);
      if (priceUsd.gt(0)) {
        debt.push({ mint, symbol, amount, decimals, priceUsd, valueUsd: bor.valueUsd });
      }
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
