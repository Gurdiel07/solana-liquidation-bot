import BigNumber from "bignumber.js";
import { LiquidationOpportunity, BotConfig } from "../types";
import { createModuleLogger } from "../utils/logger";

const log = createModuleLogger("RISK");

interface RiskCheck {
  name: string;
  passed: boolean;
  reason?: string;
}

export class RiskManager {
  private minProfitUsd: BigNumber;
  private maxGasLamports: number;
  private recentAttempts: Map<string, number> = new Map();
  private cooldownMs = 10_000;
  private maxConcurrentLiquidations = 10;
  private activeLiquidations = 0;

  constructor(config: BotConfig) {
    this.minProfitUsd = new BigNumber(config.minProfitUsd);
    this.maxGasLamports = config.maxGasLamports;
  }

  /**
   * Run all risk checks on an opportunity.
   * Returns true only if ALL checks pass.
   */
  shouldExecute(opportunity: LiquidationOpportunity): boolean {
    const checks = this.runChecks(opportunity);
    const allPassed = checks.every((c) => c.passed);

    if (!allPassed) {
      const failed = checks.filter((c) => !c.passed);
      log.warn(
        `Rejected ${opportunity.position.id}: ${failed.map((f) => f.reason).join(", ")}`
      );
    }

    return allPassed;
  }

  private runChecks(opp: LiquidationOpportunity): RiskCheck[] {
    return [
      this.checkMinProfit(opp),
      this.checkCooldown(opp),
      this.checkConcurrency(),
      this.checkPositionAge(opp),
    ];
  }

  private checkMinProfit(opp: LiquidationOpportunity): RiskCheck {
    const passed = opp.netProfitUsd.gte(this.minProfitUsd);
    return {
      name: "min_profit",
      passed,
      reason: passed
        ? undefined
        : `Net profit $${opp.netProfitUsd.toFixed(2)} below min $${this.minProfitUsd.toFixed(2)}`,
    };
  }

  private checkCooldown(opp: LiquidationOpportunity): RiskCheck {
    const lastAttempt = this.recentAttempts.get(opp.position.id);
    if (!lastAttempt) return { name: "cooldown", passed: true };

    const elapsed = Date.now() - lastAttempt;
    const passed = elapsed > this.cooldownMs;
    return {
      name: "cooldown",
      passed,
      reason: passed
        ? undefined
        : `Position on cooldown (${Math.round((this.cooldownMs - elapsed) / 1000)}s remaining)`,
    };
  }

  private checkConcurrency(): RiskCheck {
    const passed = this.activeLiquidations < this.maxConcurrentLiquidations;
    return {
      name: "concurrency",
      passed,
      reason: passed
        ? undefined
        : `Max concurrent liquidations reached (${this.maxConcurrentLiquidations})`,
    };
  }

  private checkPositionAge(opp: LiquidationOpportunity): RiskCheck {
    const age = Date.now() - opp.position.lastUpdated;
    const maxAge = 120_000; // allow full scan cycle to complete before expiring
    const passed = age < maxAge;
    return {
      name: "position_age",
      passed,
      reason: passed ? undefined : `Position data is stale (${Math.round(age / 1000)}s old)`,
    };
  }

  markAttempted(positionId: string): void {
    this.recentAttempts.set(positionId, Date.now());
    this.activeLiquidations++;
  }

  markCompleted(): void {
    this.activeLiquidations = Math.max(0, this.activeLiquidations - 1);
  }

  clearCooldown(positionId: string): void {
    this.recentAttempts.delete(positionId);
  }

  cleanup(): void {
    const now = Date.now();
    for (const [id, ts] of this.recentAttempts) {
      if (now - ts > this.cooldownMs * 2) {
        this.recentAttempts.delete(id);
      }
    }
  }
}
