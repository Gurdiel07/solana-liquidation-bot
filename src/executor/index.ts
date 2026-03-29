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
} from "../types";
import BigNumber from "bignumber.js";
import { getConnection, getWallet } from "../utils/rpc";
import { createModuleLogger } from "../utils/logger";

const log = createModuleLogger("EXECUTOR");

export class Executor {
  private connection: Connection;
  private wallet: Keypair;
  private config: BotConfig;

  constructor(config: BotConfig) {
    this.config = config;
    this.connection = getConnection(config);
    this.wallet = getWallet(config);
  }

  /**
   * Execute a liquidation opportunity.
   *
   * Flow:
   * 1. Build liquidation instruction(s) based on protocol
   * 2. Add compute budget instructions for priority
   * 3. Sign and send transaction
   * 4. Confirm and return result
   *
   * For MVP, this is a placeholder that logs what WOULD happen.
   * Real implementation requires protocol-specific instruction builders.
   */
  async execute(opportunity: LiquidationOpportunity): Promise<LiquidationResult> {
    const { position } = opportunity;
    log.info(
      `Executing liquidation: ${position.protocol} | ${position.id} | est. profit: $${opportunity.netProfitUsd.toFixed(2)}`
    );

    try {
      const instructions = await this.buildLiquidationInstructions(opportunity);

      if (instructions.length === 0) {
        return this.failResult(opportunity, "No instructions built (protocol not yet implemented)");
      }

      const tx = new Transaction();

      // Set compute budget for priority
      tx.add(
        ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }),
        ComputeBudgetProgram.setComputeUnitPrice({
          microLamports: this.config.maxGasLamports,
        })
      );

      for (const ix of instructions) {
        tx.add(ix);
      }

      const { blockhash } = await this.connection.getLatestBlockhash("confirmed");
      tx.recentBlockhash = blockhash;
      tx.feePayer = this.wallet.publicKey;

      log.info("Sending transaction...");
      const signature = await sendAndConfirmTransaction(
        this.connection,
        tx,
        [this.wallet],
        { commitment: "confirmed", maxRetries: 2 }
      );

      log.info(`Transaction confirmed: ${signature}`);

      return {
        opportunity,
        txSignature: signature,
        status: TxStatus.CONFIRMED,
        actualProfitUsd: opportunity.netProfitUsd, // TODO: calculate actual from tx results
        gasUsed: this.config.maxGasLamports,
        error: null,
        executedAt: Date.now(),
      };
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      return this.failResult(opportunity, errorMsg);
    }
  }

  /**
   * Build protocol-specific liquidation instructions.
   * Each protocol has different instruction layouts.
   *
   * TODO: Implement per-protocol:
   * - MarginFi: liquidate instruction via marginfi-v2 program
   * - Solend: liquidateObligation instruction
   * - Kamino: liquidate via klend program
   */
  private async buildLiquidationInstructions(
    opportunity: LiquidationOpportunity
  ): Promise<TransactionInstruction[]> {
    log.warn(
      `Instruction builder for ${opportunity.position.protocol} not yet implemented. ` +
      `This is where protocol-specific TX construction goes.`
    );
    return [];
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
