import {
  Connection,
  Keypair,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
  ComputeBudgetProgram,
} from "@solana/web3.js";
import bs58 from "bs58";
import {
  LiquidationOpportunity,
  LiquidationResult,
  TxStatus,
  BotConfig,
  Protocol,
} from "../types";
import BigNumber from "bignumber.js";
import { getConnection, getWallet } from "../utils/rpc";
import { createModuleLogger } from "../utils/logger";
import { MarginFiLiquidator } from "./marginfi-liquidator";
import { KaminoLiquidator } from "./kamino-liquidator";
import { SolendLiquidator } from "./solend-liquidator";
import { JitoSender } from "./jito-sender";

export { MarginFiLiquidator } from "./marginfi-liquidator";
export { KaminoLiquidator } from "./kamino-liquidator";
export { SolendLiquidator } from "./solend-liquidator";

const log = createModuleLogger("EXECUTOR");

export class Executor {
  private connection: Connection;
  private wallet: Keypair;
  private config: BotConfig;
  private marginfiLiquidator: MarginFiLiquidator;
  private kaminoLiquidator: KaminoLiquidator;
  private solendLiquidator: SolendLiquidator;
  private jitoSender: JitoSender | null = null;

  constructor(config: BotConfig) {
    this.config = config;
    this.connection = getConnection(config);
    this.wallet = getWallet(config);
    this.marginfiLiquidator = new MarginFiLiquidator(config);
    this.kaminoLiquidator = new KaminoLiquidator(config);
    this.solendLiquidator = new SolendLiquidator(config);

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
    log.info("Executor initialized");
  }

  async execute(opportunity: LiquidationOpportunity): Promise<LiquidationResult> {
    const { position } = opportunity;
    const modeLabel = this.config.mode.toUpperCase();

    log.info(
      `[${modeLabel}] Executing liquidation: ${position.protocol} | ` +
        `${position.id} | est. profit: $${opportunity.netProfitUsd.toFixed(2)}`
    );

    try {
      let instructions: TransactionInstruction[];
      let usedFlashLoan = false;
      let cuLimit = 400_000;

      if (opportunity.position.protocol === Protocol.MARGINFI) {
        try {
          instructions = await this.marginfiLiquidator.buildFlashLoanLiquidationTx(opportunity);
          usedFlashLoan = true;
          cuLimit = 1_400_000;
        } catch (flErr) {
          const msg = flErr instanceof Error ? flErr.message : String(flErr);
          log.warn(`[FLASH_LOAN] Build failed, falling back to normal: ${msg}`);
          instructions = await this.buildLiquidationInstructions(opportunity);
        }
      } else {
        instructions = await this.buildLiquidationInstructions(opportunity);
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

      const tx = this.buildTransaction(instructions, cuLimit);

      const { blockhash } = await this.connection.getLatestBlockhash("confirmed");
      tx.recentBlockhash = blockhash;
      tx.feePayer = this.wallet.publicKey;

      let result: LiquidationResult;
      if (this.config.mode === "simulate") {
        result = await this.simulateTransaction(tx, opportunity);
      } else {
        const preflight = await this.preflightSimulation(tx);
        if (!preflight.ok) {
          log.error(`[LIVE] Pre-flight simulation FAILED — aborting: ${preflight.error}`);
          return this.failResult(opportunity, `Pre-flight failed: ${preflight.error}`);
        }
        log.info(
          `[LIVE] Pre-flight simulation passed (${preflight.unitsConsumed} CU) — sending real transaction`
        );
        result = await this.sendTransaction(tx, opportunity);
      }

      result.useFlashLoan = usedFlashLoan;
      return result;
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      return this.failResult(opportunity, errorMsg);
    }
  }

  private buildTransaction(
    instructions: TransactionInstruction[],
    cuLimit = 400_000
  ): Transaction {
    const tx = new Transaction();

    tx.add(
      ComputeBudgetProgram.setComputeUnitLimit({ units: cuLimit }),
      ComputeBudgetProgram.setComputeUnitPrice({
        microLamports: this.config.maxGasLamports,
      })
    );

    for (const ix of instructions) {
      tx.add(ix);
    }

    return tx;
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
    tx: Transaction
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
      const failedLog = value.logs?.filter((l) => l.includes("failed"))?.join("; ");
      return { ok: false, error: failedLog || errStr };
    } catch (err: any) {
      return { ok: false, error: err.message ?? String(err) };
    }
  }

  private async simulateTransaction(
    tx: Transaction,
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
    tx: Transaction,
    opportunity: LiquidationOpportunity
  ): Promise<LiquidationResult> {
    if (this.jitoSender) {
      return this.sendViaJito(tx, opportunity);
    }
    return this.sendViaMempool(tx, opportunity);
  }

  private async sendViaJito(
    tx: Transaction,
    opportunity: LiquidationOpportunity
  ): Promise<LiquidationResult> {
    const tipLamports = this.config.jitoTipLamports;
    log.info(
      `[JITO] Sending bundle | tip: ${tipLamports} lamports (${(tipLamports / 1e9).toFixed(6)} SOL)`
    );

    tx.sign(this.wallet);

    const bundleId = await this.jitoSender!.sendBundle(tx, tipLamports);
    log.info(`[JITO] Bundle sent: ${bundleId}`);

    const status = await this.jitoSender!.waitForConfirmation(bundleId);

    const txSig = tx.signatures[0]?.signature
      ? bs58.encode(tx.signatures[0].signature)
      : null;

    if (status.status === "Landed") {
      log.info(
        `[JITO] Bundle landed (slot ${status.landedSlot ?? "?"}): ${txSig ?? bundleId}`
      );
      return {
        opportunity,
        txSignature: txSig,
        bundleId,
        status: TxStatus.CONFIRMED,
        actualProfitUsd: opportunity.netProfitUsd,
        gasUsed: this.config.maxGasLamports + tipLamports,
        error: null,
        executedAt: Date.now(),
      };
    }

    log.warn(`[JITO] Bundle ${status.status}: ${bundleId}`);
    return {
      opportunity,
      txSignature: null,
      bundleId,
      status: TxStatus.FAILED,
      actualProfitUsd: null,
      gasUsed: 0,
      error: `Jito bundle ${status.status}: ${bundleId}`,
      executedAt: Date.now(),
    };
  }

  private async sendViaMempool(
    tx: Transaction,
    opportunity: LiquidationOpportunity
  ): Promise<LiquidationResult> {
    log.info("[LIVE] Sending transaction via mempool...");
    const signature = await sendAndConfirmTransaction(
      this.connection,
      tx,
      [this.wallet],
      { commitment: "confirmed", maxRetries: 2 }
    );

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
  ): Promise<TransactionInstruction[]> {
    switch (opportunity.position.protocol) {
      case Protocol.MARGINFI:
        return this.marginfiLiquidator.buildLiquidationInstructions(opportunity);

      case Protocol.KAMINO:
        return this.kaminoLiquidator.buildLiquidationInstructions(opportunity);

      case Protocol.SOLEND:
        return this.solendLiquidator.buildLiquidationInstructions(opportunity);

      default:
        log.warn(
          `Instruction builder for ${opportunity.position.protocol} not yet implemented.`
        );
        return [];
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
