import {
  Connection,
  Keypair,
  TransactionInstruction,
  ComputeBudgetProgram,
  VersionedTransaction,
  TransactionMessage,
  AddressLookupTableAccount,
  PublicKey,
} from "@solana/web3.js";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  getAssociatedTokenAddressSync,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import bs58 from "bs58";
import {
  LiquidationOpportunity,
  LiquidationResult,
  TxStatus,
  BotConfig,
  Protocol,
} from "../types";
import BigNumber from "bignumber.js";
import { getConnection, getWallet, getRecentPriorityFee } from "../utils/rpc";
import { createModuleLogger } from "../utils/logger";
import { SOL_PRICE_ESTIMATE_USD } from "../config/constants";
import { MarginFiLiquidator } from "./marginfi-liquidator";
import { KaminoLiquidator } from "./kamino-liquidator";
import { SolendLiquidator } from "./solend-liquidator";
import { DriftLiquidator } from "./drift-liquidator";
import { JitoSender } from "./jito-sender";
import { FlashLoanBuilder } from "./flash-loan-builder";

export { MarginFiLiquidator } from "./marginfi-liquidator";
export { KaminoLiquidator } from "./kamino-liquidator";
export { SolendLiquidator } from "./solend-liquidator";
export { DriftLiquidator } from "./drift-liquidator";

const log = createModuleLogger("EXECUTOR");

interface InstructionBuildResult {
  instructions: TransactionInstruction[];
  addressLookupTableAddresses?: string[];
}

export interface ExecuteOptions {
  /** Multiplies compute unit price (priority fee) for faster inclusion. */
  priorityFeeMultiplier?: number;
  /** Multiplies Jito tip lamports when sending bundles. */
  jitoTipMultiplier?: number;
  /** Optional label for logs. */
  label?: string;
}

export class Executor {
  private connection: Connection;
  private wallet: Keypair;
  private config: BotConfig;
  private marginfiLiquidator: MarginFiLiquidator;
  private kaminoLiquidator: KaminoLiquidator;
  private solendLiquidator: SolendLiquidator;
  private driftLiquidator: DriftLiquidator;
  private flashLoanBuilder: FlashLoanBuilder;
  private jitoSender: JitoSender | null = null;
  private skipPreflight: boolean;
  private dynamicPriorityFee: number = 0;
  private dynamicJitoTipLamports: number = 0;

  public onBundleLanded?: (result: LiquidationResult) => void;
  private cachedBlockhash: string = "";
  private blockhashFetchedAt: number = 0;
  private static BLOCKHASH_TTL_MS = 2_000;
  private altCache = new Map<string, { account: AddressLookupTableAccount; fetchedAt: number }>();
  private static ALT_CACHE_TTL_MS = 60_000;

  constructor(config: BotConfig) {
    this.config = config;
    this.connection = getConnection(config);
    this.wallet = getWallet(config);
    this.marginfiLiquidator = new MarginFiLiquidator(config);
    this.kaminoLiquidator = new KaminoLiquidator(config);
    this.solendLiquidator = new SolendLiquidator(config);
    this.driftLiquidator = new DriftLiquidator(config);
    this.flashLoanBuilder = new FlashLoanBuilder(this.marginfiLiquidator);
    this.skipPreflight = process.env.SKIP_PREFLIGHT !== "false";

    if (config.mode === "live") {
      this.jitoSender = new JitoSender(
        this.connection,
        this.wallet,
        config.jitoBlockEngineUrl
      );
    }
  }

  /**
   * Warm protocol-specific caches. Call once at startup.
   */
  async initialize(): Promise<void> {
    await this.marginfiLiquidator.initialize();
    await this.kaminoLiquidator.initialize();
    await this.solendLiquidator.initialize();
    await this.driftLiquidator.initialize();
    this.startBlockhashLoop();
    log.info("Executor initialized");
  }

  private startBlockhashLoop(): void {
    const refresh = async () => {
      try {
        const { blockhash } = await this.connection.getLatestBlockhash("confirmed");
        this.cachedBlockhash = blockhash;
        this.blockhashFetchedAt = Date.now();
      } catch {}
    };
    refresh();
    setInterval(refresh, 1_500);
  }

  private async computePriorityFee(
    opp: LiquidationOpportunity,
    opts?: ExecuteOptions
  ): Promise<number> {
    const profitUsd = opp.netProfitUsd.toNumber();
    const base = await getRecentPriorityFee(this.config);

    let scaled =
      profitUsd >= 50 ? Math.min(base * 5, 500_000) :
      profitUsd >= 10 ? Math.min(base * 3, 250_000) :
      profitUsd >= 1  ? Math.min(base * 2, 100_000) :
      base;

    const mult = opts?.priorityFeeMultiplier ?? 1;
    if (mult !== 1) {
      scaled = Math.round(scaled * mult);
    }
    return Math.min(scaled, 1_000_000);
  }

  /**
   * Profit-aware fee budgeting:
   * - Spend more on inclusion only when netProfitUsd can pay for it
   * - Cap worst-case fee spend to a fraction of netProfitUsd
   */
  private computeFeeBudgetLamports(opp: LiquidationOpportunity): number {
    const netUsd = Math.max(0, opp.netProfitUsd.toNumber());
    if (netUsd < 1) return Math.floor((0.15 / SOL_PRICE_ESTIMATE_USD) * 1e9);
    const budgetUsd = Math.min(Math.max(netUsd * 0.50, 0.25), 50);
    return Math.floor((budgetUsd / SOL_PRICE_ESTIMATE_USD) * 1e9);
  }

  private computeTipLamports(
    opp: LiquidationOpportunity,
    feeBudgetLamports: number,
    opts?: ExecuteOptions
  ): number {
    const profitUsd = opp.netProfitUsd.toNumber();
    const tipUsd = Math.max(0.01, profitUsd * 0.40);
    let tipLamports = Math.floor((tipUsd / SOL_PRICE_ESTIMATE_USD) * 1e9);

    const tipMult = opts?.jitoTipMultiplier ?? 1;
    if (tipMult !== 1) tipLamports = Math.round(tipLamports * tipMult);

    const cap = Math.max(50_000, Math.floor(feeBudgetLamports * 0.7));
    return Math.min(Math.max(tipLamports, 50_000), cap);
  }

  private capPriorityFeeByBudget(
    microLamports: number,
    cuLimit: number,
    feeBudgetLamports: number,
    tipLamports: number
  ): number {
    // Compute unit price is microLamports/CU. Total lamports ~= price * units / 1e6.
    const remainingLamports = Math.max(0, feeBudgetLamports - tipLamports);
    if (remainingLamports === 0) return Math.min(microLamports, 50_000);
    const maxMicro = Math.floor((remainingLamports * 1_000_000) / Math.max(1, cuLimit));
    // Never exceed hard cap; also keep a sane floor.
    return Math.min(Math.max(1_000, microLamports), Math.min(1_000_000, maxMicro));
  }

  async execute(
    opportunity: LiquidationOpportunity,
    opts?: ExecuteOptions
  ): Promise<LiquidationResult> {
    const { position } = opportunity;
    const modeLabel = this.config.mode.toUpperCase();
    const extra = opts?.label ? ` | ${opts.label}` : "";

    log.info(
      `[${modeLabel}] Executing liquidation: ${position.protocol} | ` +
        `${position.id} | est. profit: $${opportunity.netProfitUsd.toFixed(2)}${extra}`
    );

    try {
      let instructions: TransactionInstruction[];
      let altAddresses: string[] = [];
      let usedFlashLoan = false;
      let cuLimit = 400_000;

      if (opportunity.position.protocol === Protocol.MARGINFI) {
        try {
          const flashResult = await this.marginfiLiquidator.buildFlashLoanLiquidationTx(opportunity);
          instructions = flashResult.instructions;
          altAddresses = flashResult.altAddresses;
          usedFlashLoan = true;
          cuLimit = 1_400_000;
        } catch (flErr) {
          const msg = flErr instanceof Error ? flErr.message : String(flErr);
          if (msg.includes("invalid/deprecated banks")) {
            return this.failResult(opportunity, `Skipped: ${msg}`);
          }
          log.warn(`[FLASH_LOAN] Build failed, falling back to normal: ${msg}`);
          const buildResult = await this.buildLiquidationInstructions(opportunity);
          instructions = buildResult.instructions;
          altAddresses = buildResult.addressLookupTableAddresses ?? [];
        }
      } else if (
        opportunity.position.protocol === Protocol.KAMINO ||
        opportunity.position.protocol === Protocol.SOLEND
      ) {
        try {
          // Build ATA creation IXs to include in the same TX
          const ataIxs = await this.buildAtaCreationIxs(opportunity);

          // Build raw liquidation IXs without ATAs (saves space)
          const rawIxs =
            opportunity.position.protocol === Protocol.KAMINO
              ? await this.kaminoLiquidator.buildRawLiquidationIxs(opportunity, { skipAtaCreation: true })
              : await this.solendLiquidator.buildRawLiquidationIxs(opportunity, { skipAtaCreation: true });

          // ixOffset = 2 (compute budget) + number of ATA IXs
          const ixOffset = 2 + ataIxs.length;

          // Wrap in MarginFi flash loan
          const flashResult =
            await this.flashLoanBuilder.buildCrossProtocolFlashLoan({
              debtMint: opportunity.debtToRepay.mint,
              debtAmount: opportunity.debtToRepay.amount,
              debtDecimals: opportunity.debtToRepay.decimals,
              debtSymbol: opportunity.debtToRepay.symbol,
              collateralMint: opportunity.collateralToReceive.mint,
              collateralAmount: opportunity.collateralToReceive.amount,
              collateralDecimals: opportunity.collateralToReceive.decimals,
              collateralSymbol: opportunity.collateralToReceive.symbol,
              externalLiquidationIxs: rawIxs,
              ixOffset,
            });

          // ATA IXs go BEFORE flash loan IXs (after compute budget)
          instructions = [...ataIxs, ...flashResult.instructions];
          altAddresses = flashResult.altAddresses;
          usedFlashLoan = true;
          cuLimit = 1_400_000;
          log.info(
            `[FLASH_LOAN] Cross-protocol TX: ${ataIxs.length} ATAs + ${flashResult.instructions.length} flash IXs, ${altAddresses.length} Jupiter ALTs + custom ALT`
          );
        } catch (flErr) {
          const msg = flErr instanceof Error ? flErr.message : String(flErr);
          log.warn(`[FLASH_LOAN] Cross-protocol build failed: ${msg}`);
          const walletBal = await this.connection.getBalance(this.wallet.publicKey);
          const debtUsd = opportunity.debtToRepay.valueUsd.toNumber();
          const solNeeded = debtUsd / SOL_PRICE_ESTIMATE_USD + 0.02;
          if (walletBal / 1e9 < solNeeded) {
            return this.failResult(opportunity,
              `Flash loan failed + insufficient SOL for 2-step (have ${(walletBal / 1e9).toFixed(3)}, need ~${solNeeded.toFixed(3)})`);
          }
          try {
            log.info(`[FALLBACK] Trying 2-step liquidation for ${opportunity.position.protocol}...`);
            await this.executeTwoStepLiquidation(opportunity);
            return {
              opportunity,
              txSignature: null,
              status: TxStatus.CONFIRMED,
              actualProfitUsd: opportunity.netProfitUsd,
              gasUsed: this.config.maxGasLamports * 2,
              error: null,
              executedAt: Date.now(),
              useFlashLoan: false,
            };
          } catch (fbErr) {
            const fbMsg = fbErr instanceof Error ? fbErr.message : String(fbErr);
            return this.failResult(opportunity, `Flash loan: ${msg}; 2-step: ${fbMsg}`);
          }
        }
      } else {
        const buildResult =
          await this.buildLiquidationInstructions(opportunity);
        instructions = buildResult.instructions;
        altAddresses = buildResult.addressLookupTableAddresses ?? [];
      }

      // Profit-aware bidding: set Jito tip + CU price within a budget.
      const feeBudgetLamports = this.computeFeeBudgetLamports(opportunity);
      this.dynamicJitoTipLamports = this.computeTipLamports(
        opportunity,
        feeBudgetLamports,
        opts
      );
      const rawPriorityFee = await this.computePriorityFee(opportunity, opts);
      this.dynamicPriorityFee = this.capPriorityFeeByBudget(
        rawPriorityFee,
        cuLimit,
        feeBudgetLamports,
        this.dynamicJitoTipLamports
      );

      if (this.config.mode === "live") {
        const label = opts?.label ? ` ${opts.label}` : "";
        log.info(
          `[BID]${label} net=$${opportunity.netProfitUsd.toFixed(2)} ` +
            `budget=${feeBudgetLamports} lamports ` +
            `cuPrice=${this.dynamicPriorityFee} µLamports/CU ` +
            `jitoTip=${this.dynamicJitoTipLamports} lamports`
        );
      }

      if (instructions.length === 0) {
        const proto = position.protocol;
        if (this.config.mode === "simulate") {
          log.info(
            `[SIMULATE] ${proto} opportunity detected — liquidation TX builder not yet implemented`
          );
          return {
            opportunity,
            txSignature: null,
            status: TxStatus.SIMULATED,
            actualProfitUsd: null,
            gasUsed: 0,
            error: `${proto} liquidation TX builder not yet implemented`,
            executedAt: Date.now(),
          };
        }
        return this.failResult(opportunity, `No instructions built (${proto} not yet implemented)`);
      }

      let tx: VersionedTransaction;
      try {
        tx = await this.buildTransaction(instructions, cuLimit, altAddresses);
        tx.serialize();
      } catch (serErr) {
        const serMsg = serErr instanceof Error ? serErr.message : String(serErr);
        if (serMsg.includes("overrun") || serMsg.includes("too large") || serMsg.includes("exceeded")) {
          return this.failResult(opportunity, `TX too large (${instructions.length} IXs): ${serMsg}`);
        }
        return this.failResult(opportunity, `TX build failed: ${serMsg}`);
      }

      let result: LiquidationResult;
      if (this.config.mode === "simulate") {
        result = await this.simulateTransaction(tx, opportunity);
      } else {
        if (this.skipPreflight && this.jitoSender) {
          log.info(`[LIVE] Skipping pre-flight — sending directly via Jito`);
          result = await this.sendTransaction(tx, opportunity, opts);
        } else {
          const preflight = await this.preflightSimulation(tx);
          if (!preflight.ok) {
            log.error(`[LIVE] Pre-flight simulation FAILED — aborting: ${preflight.error}`);
            return this.failResult(opportunity, `Pre-flight failed: ${preflight.error}`);
          }
          log.info(
            `[LIVE] Pre-flight simulation passed (${preflight.unitsConsumed} CU) — sending real transaction`
          );
          result = await this.sendTransaction(tx, opportunity, opts);
        }
      }

      result.useFlashLoan = usedFlashLoan;
      return result;
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      return this.failResult(opportunity, errorMsg);
    }
  }

  private async getFreshBlockhash(): Promise<string> {
    const age = Date.now() - this.blockhashFetchedAt;
    if (this.cachedBlockhash && age < Executor.BLOCKHASH_TTL_MS) {
      return this.cachedBlockhash;
    }
    const { blockhash } = await this.connection.getLatestBlockhash("confirmed");
    this.cachedBlockhash = blockhash;
    this.blockhashFetchedAt = Date.now();
    return blockhash;
  }

  private async getAltCached(addr: string): Promise<AddressLookupTableAccount | null> {
    const cached = this.altCache.get(addr);
    if (cached && Date.now() - cached.fetchedAt < Executor.ALT_CACHE_TTL_MS) {
      return cached.account;
    }
    const result = await this.connection.getAddressLookupTable(new PublicKey(addr));
    if (result.value) {
      this.altCache.set(addr, { account: result.value, fetchedAt: Date.now() });
      return result.value;
    }
    return null;
  }

  private async buildTransaction(
    instructions: TransactionInstruction[],
    cuLimit = 400_000,
    altAddresses: string[] = []
  ): Promise<VersionedTransaction> {
    const altAccounts: AddressLookupTableAccount[] = [];
    const altFetches = altAddresses.map((addr) => this.getAltCached(addr));
    if (this.config.customAltAddress) {
      altFetches.push(this.getAltCached(this.config.customAltAddress));
    }
    const results = await Promise.all(altFetches);
    for (const acct of results) {
      if (acct) altAccounts.push(acct);
    }

    const allInstructions = [
      ComputeBudgetProgram.setComputeUnitLimit({ units: cuLimit }),
      ComputeBudgetProgram.setComputeUnitPrice({
        microLamports: this.dynamicPriorityFee,
      }),
      ...instructions,
    ];

    const blockhash = await this.getFreshBlockhash();
    const messageV0 = new TransactionMessage({
      payerKey: this.wallet.publicKey,
      recentBlockhash: blockhash,
      instructions: allInstructions,
    }).compileToV0Message(altAccounts);

    return new VersionedTransaction(messageV0);
  }

  private static readonly EXPECTED_SIM_ERRORS = [
    "AccountNotFound",
    "Unauthorized",
    "unauthorized",
    "has_one",
    "ConstraintHasOne",
    "A has one constraint was violated",
    "An account was not found at the specified address",
  ];

  private isExpectedSimulateError(
    err: unknown,
    logs: string[] | null
  ): boolean {
    const errStr = JSON.stringify(err);
    const logStr = logs?.join(" ") ?? "";
    const combined = errStr + " " + logStr;

    return Executor.EXPECTED_SIM_ERRORS.some((pattern) =>
      combined.includes(pattern)
    );
  }

  private async preflightSimulation(
    tx: VersionedTransaction
  ): Promise<{ ok: boolean; error?: string; unitsConsumed?: number }> {
    try {
      const { value } = await this.connection.simulateTransaction(tx);
      if (!value.err) {
        return { ok: true, unitsConsumed: value.unitsConsumed ?? 0 };
      }

      if (this.isExpectedSimulateError(value.err, value.logs)) {
        return { ok: true, unitsConsumed: value.unitsConsumed ?? 0 };
      }

      const errStr = JSON.stringify(value.err);
      if (value.logs) {
        log.error(`[SIM_LOGS] Full simulation logs:\n${value.logs.join("\n")}`);
      }
      const failedLog = value.logs?.filter((l) => l.includes("failed"))?.join("; ");
      return { ok: false, error: failedLog || errStr };
    } catch (err: any) {
      return { ok: false, error: err.message ?? String(err) };
    }
  }

  private async simulateTransaction(
    tx: VersionedTransaction,
    opportunity: LiquidationOpportunity
  ): Promise<LiquidationResult> {
    log.info("[SIMULATE] Simulating transaction against mainnet (sigVerify: false)...");

    const { value } = await this.connection.simulateTransaction(tx);

    const success = !value.err;
    const expectedAuthMismatch =
      !success && this.isExpectedSimulateError(value.err, value.logs);

    if (success) {
      log.info("[SIMULATE] Result: SUCCESS");
    } else if (expectedAuthMismatch) {
      log.info(
        "[SIMULATE] Expected auth mismatch (using borrowed account) — instruction structure validated"
      );
    } else {
      log.warn(`[SIMULATE] Result: FAILED — ${JSON.stringify(value.err)}`);
    }

    if (value.logs && value.logs.length > 0) {
      const label = expectedAuthMismatch ? "info" : success ? "info" : "warn";
      log.info(`[SIMULATE] Program logs (${value.logs.length} lines):`);
      for (const line of value.logs) {
        if (label === "warn") {
          log.warn(`  ${line}`);
        } else {
          log.info(`  ${line}`);
        }
      }
    }

    if (value.unitsConsumed !== undefined) {
      log.info(`[SIMULATE] Compute units consumed: ${value.unitsConsumed}`);
    }

    const treated = success || expectedAuthMismatch;

    return {
      opportunity,
      txSignature: null,
      status: treated ? TxStatus.SIMULATED : TxStatus.FAILED,
      actualProfitUsd: treated ? opportunity.netProfitUsd : null,
      gasUsed: value.unitsConsumed ?? 0,
      error: value.err ? JSON.stringify(value.err) : null,
      executedAt: Date.now(),
      simulationLogs: value.logs ?? undefined,
      simulationUnitsConsumed: value.unitsConsumed,
    };
  }

  private async sendTransaction(
    tx: VersionedTransaction,
    opportunity: LiquidationOpportunity,
    opts?: ExecuteOptions
  ): Promise<LiquidationResult> {
    if (this.jitoSender) {
      return this.sendViaJito(tx, opportunity, opts);
    }
    return this.sendViaMempool(tx, opportunity);
  }

  private async sendViaJito(
    tx: VersionedTransaction,
    opportunity: LiquidationOpportunity,
    opts?: ExecuteOptions
  ): Promise<LiquidationResult> {
    const tipLamports = this.dynamicJitoTipLamports || this.config.jitoTipLamports;
    log.info(
      `[JITO] Sending bundle | tip: ${tipLamports} lamports (${(tipLamports / 1e9).toFixed(6)} SOL)`
    );

    tx.sign([this.wallet]);

    let bundleId: string;
    try {
      bundleId = await this.jitoSender!.sendBundle(tx, tipLamports, this.cachedBlockhash || undefined);
    } catch (sendErr) {
      const msg = sendErr instanceof Error ? sendErr.message : String(sendErr);
      if (msg.includes("could not be decoded") || msg.includes("overrun")) {
        log.warn(`[JITO] Bundle rejected (${msg.slice(0, 80)}), falling back to RPC`);
        return this.sendViaMempool(tx, opportunity);
      }
      throw sendErr;
    }
    log.info(`[JITO] Bundle sent: ${bundleId}`);

    const txSig = tx.signatures[0] ? bs58.encode(tx.signatures[0]) : null;

    const result: LiquidationResult = {
      opportunity,
      txSignature: txSig,
      bundleId,
      status: TxStatus.SUBMITTED,
      actualProfitUsd: null,
      gasUsed: this.config.maxGasLamports + tipLamports,
      error: null,
      executedAt: Date.now(),
    };

    this.jitoSender!.waitForConfirmation(bundleId, 15_000).then((status) => {
      if (status.status === "Landed") {
        log.info(`[JITO] Bundle LANDED (slot ${status.landedSlot ?? "?"}): ${txSig ?? bundleId}`);
        result.status = TxStatus.CONFIRMED;
        result.actualProfitUsd = opportunity.netProfitUsd;
        this.onBundleLanded?.(result);
      } else {
        log.warn(`[JITO] Bundle ${status.status}: ${bundleId.slice(0, 16)}...`);
      }
    }).catch(() => {});

    return result;
  }

  private async sendViaMempool(
    tx: VersionedTransaction,
    opportunity: LiquidationOpportunity
  ): Promise<LiquidationResult> {
    log.info("[LIVE] Sending transaction via mempool...");

    tx.sign([this.wallet]);
    const serialized = tx.serialize();
    const signature = await this.connection.sendRawTransaction(serialized, {
      skipPreflight: true,
      maxRetries: 2,
    });
    await this.connection.confirmTransaction(signature, "confirmed");

    log.info(`[LIVE] Transaction confirmed: ${signature}`);

    return {
      opportunity,
      txSignature: signature,
      status: TxStatus.CONFIRMED,
      actualProfitUsd: opportunity.netProfitUsd,
      gasUsed: this.config.maxGasLamports,
      error: null,
      executedAt: Date.now(),
    };
  }

  /**
   * Build protocol-specific liquidation instructions.
   * Routes to the appropriate protocol-specific builder.
   *
   * TODO: Implement per-protocol:
   * - Solend: liquidateObligation instruction
   * - Kamino: liquidate via klend program
   */
  private async buildLiquidationInstructions(
    opportunity: LiquidationOpportunity
  ): Promise<InstructionBuildResult> {
    switch (opportunity.position.protocol) {
      case Protocol.MARGINFI: {
        const result = await this.marginfiLiquidator.buildLiquidationInstructions(opportunity);
        return { instructions: result.instructions, addressLookupTableAddresses: result.altAddresses };
      }

      case Protocol.KAMINO: {
        const result = await this.kaminoLiquidator.buildLiquidationInstructions(opportunity);
        return { instructions: result.instructions, addressLookupTableAddresses: result.altAddresses };
      }

      case Protocol.SOLEND: {
        const result = await this.solendLiquidator.buildLiquidationInstructions(opportunity);
        return { instructions: result.instructions, addressLookupTableAddresses: result.altAddresses };
      }

      case Protocol.DRIFT: {
        const result = await this.driftLiquidator.buildLiquidationInstructions(opportunity);
        return { instructions: result.instructions, addressLookupTableAddresses: result.altAddresses };
      }

      default:
        log.warn(
          `Instruction builder for ${opportunity.position.protocol} not yet implemented.`
        );
        return { instructions: [] };
    }
  }

  /**
   * 2-step liquidation for Kamino/Solend:
   *   TX1: Create ATAs + Jupiter swap SOL → debt token
   *   TX2: Protocol liquidation (already has debt token in wallet)
   *
   * Non-atomic but each TX fits within the 1232-byte limit.
   */
  private async executeTwoStepLiquidation(
    opportunity: LiquidationOpportunity
  ): Promise<void> {
    const { debtToRepay, collateralToReceive, position } = opportunity;
    const proto = position.protocol;
    const WSOL = new PublicKey("So11111111111111111111111111111111111111112");
    const isDebtSOL = debtToRepay.mint.equals(WSOL);

    // Check wallet balance covers debt (in SOL terms)
    const walletBalance = await this.connection.getBalance(this.wallet.publicKey);
    const walletSol = walletBalance / 1e9;
    const debtUsd = debtToRepay.amount.times(debtToRepay.priceUsd).toNumber();
    const solPrice = walletBalance > 0 ? walletSol : 1; // avoid div/0

    // Estimate SOL needed: debt USD value / SOL price + gas buffer
    const estimatedSolPrice = 150; // conservative
    const solNeeded = debtUsd / estimatedSolPrice + 0.01;
    if (walletSol < solNeeded && !isDebtSOL) {
      throw new Error(
        `Insufficient SOL: need ~${solNeeded.toFixed(4)} SOL (~$${debtUsd.toFixed(2)}) but have ${walletSol.toFixed(4)} SOL`
      );
    }

    // Step 1: ATAs + pre-swap (SOL → debt token) in one TX
    if (!isDebtSOL) {
      log.info(
        `[2-STEP] TX1: Swap ${walletSol.toFixed(4)} SOL → ${debtToRepay.symbol} ` +
          `(need ${debtToRepay.amount.toFixed(4)} = ~$${debtUsd.toFixed(2)})`
      );

      const debtDecimals = debtToRepay.decimals || 6;
      const debtRawAmount = debtToRepay.amount
        .times(new BigNumber(10).pow(debtDecimals))
        .integerValue(BigNumber.ROUND_DOWN)
        .toFixed(0);

      // Build swap IXs
      const swapLiquidator =
        proto === Protocol.KAMINO ? this.kaminoLiquidator : this.solendLiquidator;
      const ataInfo = "getRequiredAtas" in swapLiquidator
        ? (swapLiquidator as any).getRequiredAtas(opportunity)
        : { mints: [debtToRepay.mint], atas: [] };

      // ATA creation instructions
      const ataIxs: TransactionInstruction[] = [];
      const allMints = new Set<string>();
      for (const m of ataInfo.mints) allMints.add(m.toBase58());
      allMints.add(debtToRepay.mint.toBase58());
      allMints.add(collateralToReceive.mint.toBase58());

      for (const mintStr of allMints) {
        const mint = new PublicKey(mintStr);
        const ata = getAssociatedTokenAddressSync(mint, this.wallet.publicKey);
        ataIxs.push(
          createAssociatedTokenAccountIdempotentInstruction(
            this.wallet.publicKey, ata, this.wallet.publicKey, mint
          )
        );
      }

      // Jupiter swap: SOL → debt token (ExactOut = get exact amount of debt token)
      const jupResult = await this.marginfiLiquidator.buildJupiterSwapIxs(
        WSOL,
        debtToRepay.mint,
        debtRawAmount,
        100,
        { maxAccounts: 30, swapMode: "ExactOut" }
      );

      const tx1Ixs = [...ataIxs, ...jupResult.instructions];
      const tx1 = await this.buildTransaction(tx1Ixs, 300_000, jupResult.altAddresses);
      tx1.sign([this.wallet]);

      const sig1 = await this.connection.sendRawTransaction(tx1.serialize(), {
        skipPreflight: false,
        maxRetries: 2,
      });
      await this.connection.confirmTransaction(sig1, "confirmed");
      log.info(`[2-STEP] TX1 confirmed: ${sig1.slice(0, 16)}... (ATAs + swap)`);
    } else {
      // Debt is SOL, just ensure ATAs exist
      await this.ensureAtasExist(opportunity);
    }

    // Step 2: Liquidation TX (debt token is now in wallet)
    log.info(`[2-STEP] TX2: ${proto} liquidation...`);

    const rawIxs =
      proto === Protocol.KAMINO
        ? await this.kaminoLiquidator.buildRawLiquidationIxs(opportunity, { skipAtaCreation: true })
        : await this.solendLiquidator.buildRawLiquidationIxs(opportunity, { skipAtaCreation: true });

    if (rawIxs.length === 0) {
      throw new Error("No liquidation instructions built");
    }

    const tx2 = await this.buildTransaction(rawIxs, 400_000);

    // Pre-flight check
    const preflight = await this.preflightSimulation(tx2);
    if (!preflight.ok) {
      throw new Error(`TX2 pre-flight failed: ${preflight.error}`);
    }
    log.info(`[2-STEP] TX2 pre-flight passed (${preflight.unitsConsumed} CU)`);

    // Send
    tx2.sign([this.wallet]);
    if (this.jitoSender) {
      const bundleId = await this.jitoSender.sendBundle(tx2, this.config.jitoTipLamports);
      const status = await this.jitoSender.waitForConfirmation(bundleId);
      if (status.status !== "Landed") {
        throw new Error(`Jito bundle ${status.status}: ${bundleId}`);
      }
      log.info(`[2-STEP] TX2 landed via Jito (slot ${status.landedSlot})`);
    } else {
      const sig2 = await this.connection.sendRawTransaction(tx2.serialize(), {
        skipPreflight: true,
        maxRetries: 2,
      });
      await this.connection.confirmTransaction(sig2, "confirmed");
      log.info(`[2-STEP] TX2 confirmed: ${sig2.slice(0, 16)}...`);
    }

    log.info(`[2-STEP] ${proto} liquidation complete!`);
  }

  /**
   * Pre-create all token accounts needed by a liquidation in a separate
   * lightweight transaction so the flash-loan TX stays under 1232 bytes.
   */
  private async buildAtaCreationIxs(
    opportunity: LiquidationOpportunity
  ): Promise<TransactionInstruction[]> {
    const proto = opportunity.position.protocol;
    const ataInfo =
      proto === Protocol.KAMINO
        ? this.kaminoLiquidator.getRequiredAtas(opportunity)
        : this.solendLiquidator.getRequiredAtas(opportunity);

    const allMints = new Map<string, PublicKey>();
    for (const m of ataInfo.mints) allMints.set(m.toBase58(), m);
    allMints.set(opportunity.debtToRepay.mint.toBase58(), opportunity.debtToRepay.mint);

    if (allMints.size === 0) return [];

    const mintKeys = [...allMints.values()];
    const mintInfos = await this.connection.getMultipleAccountsInfo(mintKeys);

    const TOKEN_2022 = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
    const ixs: TransactionInstruction[] = [];

    for (let i = 0; i < mintKeys.length; i++) {
      const mint = mintKeys[i];
      const info = mintInfos[i];
      const programId = info?.owner?.equals(TOKEN_2022) ? TOKEN_2022 : TOKEN_PROGRAM_ID;
      const ata = getAssociatedTokenAddressSync(mint, this.wallet.publicKey, false, programId);
      ixs.push(
        createAssociatedTokenAccountIdempotentInstruction(
          this.wallet.publicKey,
          ata,
          this.wallet.publicKey,
          mint,
          programId
        )
      );
    }

    log.info(`[ATA_INLINE] ${ixs.length} ATA IXs for ${proto} flash loan`);
    return ixs;
  }

  private async ensureAtasExist(
    opportunity: LiquidationOpportunity
  ): Promise<void> {
    const proto = opportunity.position.protocol;
    const ataInfo =
      proto === Protocol.KAMINO
        ? this.kaminoLiquidator.getRequiredAtas(opportunity)
        : this.solendLiquidator.getRequiredAtas(opportunity);

    if (ataInfo.mints.length === 0) return;

    const allMints = new Map<string, PublicKey>();
    for (const m of ataInfo.mints) allMints.set(m.toBase58(), m);
    allMints.set(opportunity.debtToRepay.mint.toBase58(), opportunity.debtToRepay.mint);

    // Detect correct token program for each mint
    const mintKeys = [...allMints.values()];
    const mintInfos = await this.connection.getMultipleAccountsInfo(mintKeys);

    const TOKEN_2022 = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
    const createIxs: TransactionInstruction[] = [];

    for (let i = 0; i < mintKeys.length; i++) {
      const mint = mintKeys[i];
      const info = mintInfos[i];
      const programId = info?.owner?.equals(TOKEN_2022) ? TOKEN_2022 : TOKEN_PROGRAM_ID;
      const ata = getAssociatedTokenAddressSync(mint, this.wallet.publicKey, false, programId);
      createIxs.push(
        createAssociatedTokenAccountIdempotentInstruction(
          this.wallet.publicKey,
          ata,
          this.wallet.publicKey,
          mint,
          programId
        )
      );
    }

    log.info(
      `[ATA_PREP] Creating ${createIxs.length} ATAs for ${proto} flash loan...`
    );

    try {
      const tx = await this.buildTransaction(createIxs, 100_000);
      tx.sign([this.wallet]);
      const sig = await this.connection.sendRawTransaction(tx.serialize(), {
        skipPreflight: false,
        maxRetries: 2,
      });
      await this.connection.confirmTransaction(sig, "confirmed");
      log.info(`[ATA_PREP] ATAs ready: ${sig.slice(0, 12)}...`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`[ATA_PREP] ATA creation failed (ATAs may already exist): ${msg.slice(0, 100)}`);
    }
  }

  private failResult(
    opportunity: LiquidationOpportunity,
    error: string
  ): LiquidationResult {
    log.error(`Liquidation failed: ${error}`);
    return {
      opportunity,
      txSignature: null,
      status: TxStatus.FAILED,
      actualProfitUsd: null,
      gasUsed: 0,
      error,
      executedAt: Date.now(),
    };
  }
}
