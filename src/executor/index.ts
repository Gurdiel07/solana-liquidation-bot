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
      const instructions = await this.buildLiquidationInstructions(opportunity);

      if (instructions.length === 0) {
        return this.failResult(opportunity, "No instructions built (protocol not yet implemented)");
      }

      const tx = this.buildTransaction(instructions);

      const { blockhash } = await this.connection.getLatestBlockhash("confirmed");
      tx.recentBlockhash = blockhash;
      tx.feePayer = this.wallet.publicKey;

      if (this.config.mode === "simulate") {
        return this.simulateTransaction(tx, opportunity);
      }

      return this.sendTransaction(tx, opportunity);
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      return this.failResult(opportunity, errorMsg);
    }
  }

  private buildTransaction(instructions: TransactionInstruction[]): Transaction {
    const tx = new Transaction();

    tx.add(
      ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }),
      ComputeBudgetProgram.setComputeUnitPrice({
        microLamports: this.config.maxGasLamports,
      })
    );

    for (const ix of instructions) {
      tx.add(ix);
    }

    return tx;
  }

  private async simulateTransaction(
    tx: Transaction,
    opportunity: LiquidationOpportunity
  ): Promise<LiquidationResult> {
    log.info("[SIMULATE] Simulating transaction against mainnet (sigVerify: false)...");

    const { value } = await this.connection.simulateTransaction(tx);

    const success = !value.err;
    const statusLabel = success ? "SUCCESS" : "FAILED";
    log.info(`[SIMULATE] Result: ${statusLabel}`);

    if (value.err) {
      log.warn(`[SIMULATE] Program error: ${JSON.stringify(value.err)}`);
    }

    if (value.logs && value.logs.length > 0) {
      log.info(`[SIMULATE] Program logs (${value.logs.length} lines):`);
      for (const line of value.logs) {
        log.info(`  ${line}`);
      }
    }

    if (value.unitsConsumed !== undefined) {
      log.info(`[SIMULATE] Compute units consumed: ${value.unitsConsumed}`);
    }

    return {
      opportunity,
      txSignature: null,
      status: success ? TxStatus.SIMULATED : TxStatus.FAILED,
      actualProfitUsd: success ? opportunity.netProfitUsd : null,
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
