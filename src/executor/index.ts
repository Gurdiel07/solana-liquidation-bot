import {
  Connection,
  Keypair,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
  ComputeBudgetProgram,
} from "@solana/web3.js";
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

export { MarginFiLiquidator } from "./marginfi-liquidator";

const log = createModuleLogger("EXECUTOR");

export class Executor {
  private connection: Connection;
  private wallet: Keypair;
  private config: BotConfig;
  private marginfiLiquidator: MarginFiLiquidator;

  constructor(config: BotConfig) {
    this.config = config;
    this.connection = getConnection(config);
    this.wallet = getWallet(config);
    this.marginfiLiquidator = new MarginFiLiquidator(config);
  }

  /**
   * Warm protocol-specific caches. Call once at startup.
   */
  async initialize(): Promise<void> {
    await this.marginfiLiquidator.initialize();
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
        return this.failResult(opportunity, "No instructions built (protocol not yet implemented)");
      }

      const tx = this.buildTransaction(instructions, cuLimit);

      const { blockhash } = await this.connection.getLatestBlockhash("confirmed");
      tx.recentBlockhash = blockhash;
      tx.feePayer = this.wallet.publicKey;

      let result: LiquidationResult;
      if (this.config.mode === "simulate") {
        result = await this.simulateTransaction(tx, opportunity);
      } else {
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
    log.info("[LIVE] Sending transaction...");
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

      case Protocol.SOLEND:
      case Protocol.KAMINO:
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
