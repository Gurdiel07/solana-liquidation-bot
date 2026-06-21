import { Connection, Keypair, PublicKey, TransactionInstruction } from "@solana/web3.js";
import BigNumber from "bignumber.js";
import { BN } from "@coral-xyz/anchor";
import { DriftClient, Wallet } from "@drift-labs/sdk";
import { BASE_PRECISION, PRICE_PRECISION } from "@drift-labs/sdk/lib/node/constants/numericConstants";

import { BotConfig, LiquidationOpportunity, Protocol } from "../types";
import { getConnection, getWallet } from "../utils/rpc";
import { createModuleLogger } from "../utils/logger";

const log = createModuleLogger("DRIFT_LIQ");

function toBnRaw(amount: BigNumber, decimals: number): BN {
  const raw = amount
    .times(new BigNumber(10).pow(decimals))
    .integerValue(BigNumber.ROUND_DOWN)
    .toFixed(0);
  return new BN(raw);
}

function parsePerpMarketIndexFromPositionId(id: string): number | null {
  // Expected format: drift-perp:<marketIndex>:<userPubkey>
  if (!id.startsWith("drift-perp:")) return null;
  const parts = id.split(":");
  if (parts.length < 3) return null;
  const n = Number(parts[1]);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function bnToBig(bn: BN): BigNumber {
  return new BigNumber(bn.toString());
}

function bigToBnFloor(x: BigNumber): BN {
  const s = x.integerValue(BigNumber.ROUND_DOWN).toFixed(0);
  return new BN(s);
}

export class DriftLiquidator {
  private connection: Connection;
  private wallet: Keypair;
  private config: BotConfig;

  private driftClient?: DriftClient;
  private isReady = false;
  private mintToSpotMarketIndex = new Map<string, number>();
  private marketLookupTableAddresses: string[] = [];

  constructor(config: BotConfig) {
    this.config = config;
    this.connection = getConnection(config);
    this.wallet = getWallet(config);
  }

  async initialize(): Promise<void> {
    // Drift SDK pulls its own web3.js dependency; cast avoids duplicate Keypair type mismatch.
    const driftWallet = new Wallet(this.wallet as unknown as any);

    const client = new DriftClient({
      connection: this.connection,
      wallet: driftWallet,
      env: "mainnet-beta",
      // Avoid JSON-RPC batch polling (some RPC plans block batch requests).
      accountSubscription: { type: "websocket", commitment: "confirmed" },
    } as any);

    await client.subscribe();

    // Build mint -> spotMarketIndex map for routing liquidations.
    for (const sm of client.getSpotMarketAccounts()) {
      this.mintToSpotMarketIndex.set(sm.mint.toBase58(), sm.marketIndex);
    }

    try {
      const luts = await client.fetchAllLookupTableAccounts();
      this.marketLookupTableAddresses = luts.map((a) => a.key.toBase58());
    } catch {
      this.marketLookupTableAddresses = client.marketLookupTables?.map((p) => p.toBase58()) ?? [];
    }

    this.driftClient = client;
    this.isReady = true;
    log.info(
      `DriftLiquidator initialized — ${this.mintToSpotMarketIndex.size} spot markets, ${this.marketLookupTableAddresses.length} ALTs`
    );
  }

  async buildLiquidationInstructions(
    opportunity: LiquidationOpportunity
  ): Promise<{ instructions: TransactionInstruction[]; altAddresses: string[] }> {
    if (!this.isReady || !this.driftClient) {
      throw new Error("DriftLiquidator not initialized");
    }
    if (opportunity.position.protocol !== Protocol.DRIFT) {
      throw new Error(`DriftLiquidator called for ${opportunity.position.protocol}`);
    }

    const userAccountPublicKey = opportunity.position.accountAddress;
    const userAccount = await (this.driftClient as any).program.account.user.fetch(
      userAccountPublicKey
    );

    const perpMarketIndex = parsePerpMarketIndexFromPositionId(opportunity.position.id);
    if (perpMarketIndex !== null) {
      // Safe sizing:
      // - never take more than 25% of the current position size
      // - never exceed opp.debtToRepay.valueUsd as notional cap
      // - minimum 1 base unit in BASE_PRECISION terms (if possible)

      const perpPos = (userAccount.perpPositions as any[] | undefined)?.find(
        (p) => p?.marketIndex === perpMarketIndex
      );
      const baseAssetAmount: BN | undefined = perpPos?.baseAssetAmount;
      if (!baseAssetAmount || baseAssetAmount.isZero()) {
        throw new Error(`Skipped: Drift perp position empty for marketIndex=${perpMarketIndex}`);
      }

      const absBase = new BN(baseAssetAmount.abs().toString());
      const maxByFraction = bigToBnFloor(bnToBig(absBase).times(0.25));

      const oracle = this.driftClient.getOracleDataForPerpMarket(perpMarketIndex);
      const priceUsd = bnToBig(oracle.price).div(bnToBig(PRICE_PRECISION)); // USD per 1 base

      const notionalCapUsd = opportunity.debtToRepay.valueUsd;
      const maxByUsd = priceUsd.gt(0)
        ? bigToBnFloor(notionalCapUsd.div(priceUsd).times(bnToBig(BASE_PRECISION)))
        : new BN("0");

      let maxBaseAssetAmount = absBase;
      if (maxByFraction.gt(new BN("0")) && maxByFraction.lt(maxBaseAssetAmount)) {
        maxBaseAssetAmount = maxByFraction;
      }
      if (maxByUsd.gt(new BN("0")) && maxByUsd.lt(maxBaseAssetAmount)) {
        maxBaseAssetAmount = maxByUsd;
      }
      if (maxBaseAssetAmount.lte(new BN("0"))) {
        throw new Error("Skipped: Drift perp sizing produced 0 maxBaseAssetAmount");
      }

      const ix = await this.driftClient.getLiquidatePerpIx(
        userAccountPublicKey,
        userAccount,
        perpMarketIndex,
        maxBaseAssetAmount
      );

      log.info(
        `Built Drift PERP liquidation: marketIndex=${perpMarketIndex} maxBase=${maxBaseAssetAmount.toString()} | user=${userAccountPublicKey
          .toBase58()
          .slice(0, 10)}...`
      );

      return {
        instructions: [ix],
        altAddresses: this.marketLookupTableAddresses,
      };
    }

    const liabilityMint = opportunity.debtToRepay.mint.toBase58();
    const assetMint = opportunity.collateralToReceive.mint.toBase58();

    const liabilityMarketIndex = this.mintToSpotMarketIndex.get(liabilityMint);
    const assetMarketIndex = this.mintToSpotMarketIndex.get(assetMint);

    if (liabilityMarketIndex === undefined) {
      throw new Error(`Drift: unknown liability mint (spot market not found): ${liabilityMint}`);
    }
    if (assetMarketIndex === undefined) {
      throw new Error(`Drift: unknown asset mint (spot market not found): ${assetMint}`);
    }

    const decimals = opportunity.debtToRepay.decimals ?? 6;
    const maxLiabilityTransfer = toBnRaw(opportunity.debtToRepay.amount, decimals);

    // Build permissionless spot liquidation instruction.
    // Uses Drift SDK to attach correct remaining accounts (markets + oracles).
    const ix = await this.driftClient.getLiquidateSpotIx(
      userAccountPublicKey,
      userAccount,
      assetMarketIndex,
      liabilityMarketIndex,
      maxLiabilityTransfer
    );

    log.info(
      `Built Drift liquidation: repay ${opportunity.debtToRepay.symbol} (spot ${liabilityMarketIndex}) ` +
        `→ seize ${opportunity.collateralToReceive.symbol} (spot ${assetMarketIndex}) ` +
        `| user=${userAccountPublicKey.toBase58().slice(0, 10)}...`
    );

    return {
      instructions: [ix],
      altAddresses: this.marketLookupTableAddresses,
    };
  }
}

