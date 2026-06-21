import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import BigNumber from "bignumber.js";
import { BN } from "@coral-xyz/anchor";
import { DriftClient, User, Wallet } from "@drift-labs/sdk";
import { PRICE_PRECISION, QUOTE_PRECISION } from "@drift-labs/sdk/lib/node/constants/numericConstants";
import { EventEmitter } from "events";
import { createHash } from "crypto";

import { AssetAmount, Position, Protocol } from "../types";
import { IProtocolScanner } from "./protocol-scanner";
import { createModuleLogger } from "../utils/logger";
import { TOKEN_MINTS } from "../config/constants";

const log = createModuleLogger("DRIFT");

const USER_ACCOUNT_DISCRIMINATOR = createHash("sha256")
  .update("account:User")
  .digest()
  .subarray(0, 8);

function bnToBig(bn: BN): BigNumber {
  return new BigNumber(bn.toString());
}

function bnDiv(bn: BN, denom: BN): BigNumber {
  return bnToBig(bn).div(bnToBig(denom));
}

class StaticUserAccountSubscriber {
  // Minimal implementation of Drift's UserAccountSubscriber interface (runtime shape-only).
  // We avoid subscribing thousands of user accounts; we only provide the account snapshot we already fetched.
  readonly eventEmitter: EventEmitter;
  isSubscribed = false;
  private dataAndSlot?: { data: unknown; slot: number };

  constructor() {
    this.eventEmitter = new EventEmitter();
  }

  async subscribe(userAccount?: unknown): Promise<boolean> {
    if (userAccount) {
      this.dataAndSlot = { data: userAccount, slot: 0 };
    }
    this.isSubscribed = true;
    return true;
  }

  async fetch(): Promise<void> {
    return;
  }

  updateData(userAccount: unknown, slot: number): void {
    this.dataAndSlot = { data: userAccount, slot };
    this.eventEmitter.emit("userAccountUpdate", userAccount);
    this.eventEmitter.emit("update");
  }

  async unsubscribe(): Promise<void> {
    this.isSubscribed = false;
  }

  getUserAccountAndSlot(): { data: unknown; slot: number } {
    if (!this.dataAndSlot) {
      throw new Error("StaticUserAccountSubscriber missing user account data");
    }
    return this.dataAndSlot;
  }
}

export class DriftScanner implements IProtocolScanner {
  readonly protocol = Protocol.DRIFT;

  private driftClient?: DriftClient;
  private isReady = false;
  private lastInitAt = 0;

  // Targeted scan cache: keep a rolling set of “interesting” users to re-check first.
  // key = userAccount pubkey (base58)
  private hotUsers = new Map<string, { score: number; lastSeen: number }>();
  private cachedPubkeys: PublicKey[] = [];
  private lastKeyFetchAt = 0;
  private static KEY_CACHE_TTL_MS = 300_000;

  async fetchAllPositions(connection: Connection): Promise<Position[]> {
    return this.scanPositions(connection, Infinity);
  }

  async fetchLiquidatablePositions(connection: Connection, maxHealthFactor: number): Promise<Position[]> {
    return this.scanPositions(connection, maxHealthFactor);
  }

  private async ensureClient(connection: Connection): Promise<DriftClient> {
    const now = Date.now();
    if (this.driftClient && this.isReady && now - this.lastInitAt < 10 * 60_000) {
      return this.driftClient;
    }

    // Drift SDK pulls its own web3.js dependency; cast avoids duplicate Keypair type mismatch.
    const wallet = new Wallet(Keypair.generate() as unknown as any);

    const client = new DriftClient({
      connection,
      wallet,
      env: "mainnet-beta",
      // Avoid JSON-RPC batch polling (some RPC plans block batch requests).
      accountSubscription: { type: "websocket", commitment: "confirmed" },
    } as any);

    await client.subscribe();
    this.driftClient = client;
    this.isReady = true;
    this.lastInitAt = now;
    return client;
  }

  private async scanPositions(connection: Connection, maxHealthFactor: number): Promise<Position[]> {
    const start = Date.now();

    try {
      const driftClient = await this.ensureClient(connection);

      const now = Date.now();
      if (this.cachedPubkeys.length === 0 || now - this.lastKeyFetchAt >= DriftScanner.KEY_CACHE_TTL_MS) {
        const stubs = await connection.getProgramAccounts(driftClient.program.programId, {
          filters: [
            {
              memcmp: {
                offset: 0,
                bytes: USER_ACCOUNT_DISCRIMINATOR.toString("base64"),
                encoding: "base64",
              },
            },
          ],
          dataSlice: { offset: 0, length: 0 },
        });

        this.cachedPubkeys = stubs.map((s) => s.pubkey);
        this.lastKeyFetchAt = Date.now();
        log.info(`Key cache refreshed: ${this.cachedPubkeys.length} user accounts (${Date.now() - start}ms)`);
      } else {
        log.info(`Using cached keys: ${this.cachedPubkeys.length} user accounts`);
      }

      const allPubkeys = [...this.cachedPubkeys];
      if (allPubkeys.length === 0) return [];

      const HOT_LIMIT = 800;
      const SAMPLE_LIMIT = 1700;

      const hotList = [...this.hotUsers.entries()]
        .sort((a, b) => a[1].score - b[1].score)
        .slice(0, HOT_LIMIT)
        .map(([k]) => k);

      // Random discovery sample
      let samplePubkeys = allPubkeys;
      if (samplePubkeys.length > SAMPLE_LIMIT) {
        const maxOff = samplePubkeys.length - SAMPLE_LIMIT;
        const off = Math.floor(Math.random() * (maxOff + 1));
        samplePubkeys = samplePubkeys.slice(off, off + SAMPLE_LIMIT);
      }

      const pubkeys: PublicKey[] = [];
      const seen = new Set<string>();
      for (const k of hotList) {
        if (!seen.has(k)) {
          pubkeys.push(new PublicKey(k));
          seen.add(k);
        }
      }
      for (const pk of samplePubkeys) {
        const k = pk.toBase58();
        if (!seen.has(k)) {
          pubkeys.push(pk);
          seen.add(k);
        }
      }

      // Keep cache bounded
      const HOT_TTL_MS = 20 * 60_000;
      const nowHot = Date.now();
      for (const [k, v] of this.hotUsers) {
        if (nowHot - v.lastSeen > HOT_TTL_MS) this.hotUsers.delete(k);
      }
      if (this.hotUsers.size > 10_000) {
        const toDrop = [...this.hotUsers.entries()]
          .sort((a, b) => a[1].score - b[1].score)
          .slice(8_000);
        for (const [k] of toDrop) this.hotUsers.delete(k);
      }

      const threshold = new BigNumber(maxHealthFactor);
      const out: Position[] = [];

      const BATCH_SIZE = 100;
      for (let i = 0; i < pubkeys.length; i += BATCH_SIZE) {
        const batch = pubkeys.slice(i, i + BATCH_SIZE);
        const infos = await connection.getMultipleAccountsInfo(batch);

        for (let j = 0; j < batch.length; j++) {
          const info = infos[j];
          if (!info?.data) continue;

          const userPk = batch[j];
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const userAccount = (driftClient.program.coder.accounts as any).decode(
            "User",
            info.data
          );

          // Fast skip: no spot positions at all.
          if (!userAccount?.spotPositions?.length) continue;

          const staticSub = new StaticUserAccountSubscriber();
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const user = new User({
            driftClient,
            userAccountPublicKey: userPk,
            accountSubscription: { type: "custom", userAccountSubscriber: staticSub as any },
          } as any);
          await user.subscribe(userAccount as any);

          // Track “hotness” even if not liquidatable yet
          // Drift health is 0..100 (lower = worse). Keep low-health accounts.
          const health = user.getHealth();
          if (Number.isFinite(health) && health <= 25) {
            this.hotUsers.set(userPk.toBase58(), { score: health, lastSeen: Date.now() });
          }

          const liq = user.canBeLiquidated();
          if (!liq?.canBeLiquidated) continue;

          // ── PERP (isolated) liquidations ──
          // Drift exposes liquidation statuses for cross + isolated positions.
          // We convert isolated liquidatable positions into synthetic USD (USDC) debt/collateral
          // so the analyzer can rank them and the executor can size safely.
          try {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const isoMap: Map<number, any> | undefined = (liq as any).isolatedPositions;
            if (isoMap && isoMap.size > 0) {
              for (const [marketIndex, st] of isoMap.entries()) {
                if (!st?.canBeLiquidated) continue;
                const marginReqUsd = bnDiv(st.marginRequirement, QUOTE_PRECISION);
                const totalCollUsd = bnDiv(st.totalCollateral, QUOTE_PRECISION);
                if (marginReqUsd.lte(0) || totalCollUsd.lte(0)) continue;

                const hf = totalCollUsd.div(marginReqUsd);
                if (Number.isFinite(maxHealthFactor) && hf.gt(threshold)) continue;

                // Cap the "repay" size to the global USD guard by setting debtToRepay value accordingly.
                // We model debt/collateral in USDC for ranking only (executor uses on-chain sizing).
                const CAP_USD = new BigNumber(250_000); // safety cap for synthetic ranking values
                const debtUsd = BigNumber.min(marginReqUsd, CAP_USD);
                const collUsd = BigNumber.min(totalCollUsd, CAP_USD);

                const debtAsset: AssetAmount = {
                  mint: TOKEN_MINTS.USDC,
                  symbol: "USDC",
                  amount: debtUsd, // 1:1 for synthetic quote
                  decimals: 6,
                  priceUsd: new BigNumber(1),
                  valueUsd: debtUsd,
                };
                const collAsset: AssetAmount = {
                  mint: TOKEN_MINTS.USDC,
                  symbol: "USDC",
                  amount: collUsd,
                  decimals: 6,
                  priceUsd: new BigNumber(1),
                  valueUsd: collUsd,
                };

                // Make PERP liquidations always "hot".
                this.hotUsers.set(userPk.toBase58(), { score: 0, lastSeen: Date.now() });

                out.push({
                  id: `drift-perp:${marketIndex}:${userPk.toBase58()}`,
                  protocol: Protocol.DRIFT,
                  owner: userAccount.authority,
                  accountAddress: userPk,
                  collateral: [collAsset],
                  debt: [debtAsset],
                  healthFactor: hf,
                  totalCollateralUsd: collUsd,
                  totalDebtUsd: debtUsd,
                  lastUpdated: Date.now(),
                });
              }
            }
          } catch {
            // ignore perp conversion errors
          }

          const { collateral, debt, totalCollateralUsd, totalDebtUsd } = this.buildSpotAssets(user, driftClient);
          if (debt.length === 0 || collateral.length === 0) continue;

          const healthFactor = totalDebtUsd.gt(0)
            ? totalCollateralUsd.div(totalDebtUsd)
            : new BigNumber(999);

          if (Number.isFinite(maxHealthFactor) && healthFactor.gt(threshold)) continue;

          // Liquidatable users are always hot.
          this.hotUsers.set(userPk.toBase58(), { score: 0, lastSeen: Date.now() });

          out.push({
            id: `drift-${userPk.toBase58()}`,
            protocol: Protocol.DRIFT,
            owner: userAccount.authority,
            accountAddress: userPk,
            collateral,
            debt,
            healthFactor,
            totalCollateralUsd,
            totalDebtUsd,
            lastUpdated: Date.now(),
          });
        }
      }

      log.info(
        `${out.length} liquidatable (HF ≤ ${maxHealthFactor}) | scanned=${pubkeys.length} (hot=${hotList.length}, sample=${samplePubkeys.length}) | hotCache=${this.hotUsers.size} — ${Date.now() - start}ms`
      );
      return out;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`Drift scan failed: ${msg}`);
      return [];
    }
  }

  private buildSpotAssets(user: User, driftClient: DriftClient): {
    collateral: AssetAmount[];
    debt: AssetAmount[];
    totalCollateralUsd: BigNumber;
    totalDebtUsd: BigNumber;
  } {
    const collateral: AssetAmount[] = [];
    const debt: AssetAmount[] = [];

    let totalCollateralUsd = new BigNumber(0);
    let totalDebtUsd = new BigNumber(0);

    const active = user.getActiveSpotPositions();
    for (const sp of active) {
      const marketIndex = sp.marketIndex;
      const market = driftClient.getSpotMarketAccount(marketIndex);
      if (!market) continue;

      const mint = market.mint;
      const decimals = market.decimals ?? 6;

      const tokenAmount = user.getTokenAmount(marketIndex); // signed, spot precision (10^decimals)
      if (tokenAmount.isZero()) continue;

      const oracle = driftClient.getOracleDataForSpotMarket(marketIndex);
      const priceUsd = bnDiv(oracle.price, PRICE_PRECISION);

      const absTokens = bnToBig(tokenAmount.abs()).div(new BigNumber(10).pow(decimals));
      const valueUsd = absTokens.times(priceUsd);

      const symbol = `SPOT_${marketIndex}`;
      const entry: AssetAmount = {
        mint,
        symbol,
        amount: absTokens,
        decimals,
        priceUsd,
        valueUsd,
      };

      if (tokenAmount.isNeg()) {
        debt.push(entry);
        totalDebtUsd = totalDebtUsd.plus(valueUsd);
      } else {
        collateral.push(entry);
        totalCollateralUsd = totalCollateralUsd.plus(valueUsd);
      }
    }

    // Fallback: use Drift's own valuation if our per-asset calc is missing something.
    // (Still keep arrays-driven selection for the analyzer.)
    if (totalCollateralUsd.eq(0) || totalDebtUsd.eq(0)) {
      try {
        const totalCollQuote = bnDiv(user.getTotalCollateral("Maintenance" as any), QUOTE_PRECISION);
        const totalLiabQuote = bnDiv(user.getTotalLiabilityValue("Maintenance" as any), QUOTE_PRECISION);
        if (totalCollateralUsd.eq(0)) totalCollateralUsd = totalCollQuote;
        if (totalDebtUsd.eq(0)) totalDebtUsd = totalLiabQuote;
      } catch {
        // ignore
      }
    }

    return { collateral, debt, totalCollateralUsd, totalDebtUsd };
  }
}

