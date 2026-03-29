import BigNumber from "bignumber.js";
import { Position, LiquidationOpportunity, BotConfig } from "../types";
import { PROTOCOL_CONFIGS } from "../config/constants";
import { createModuleLogger } from "../utils/logger";

const log = createModuleLogger("ANALYZER");

export class Analyzer {
  private minProfitUsd: BigNumber;

  constructor(config: BotConfig) {
    this.minProfitUsd = new BigNumber(config.minProfitUsd);
  }

  /**
   * Analyze a batch of positions and return profitable liquidation opportunities,
   * sorted by estimated net profit (descending).
   */
  analyze(positions: Position[]): LiquidationOpportunity[] {
    const opportunities: LiquidationOpportunity[] = [];

    for (const position of positions) {
      const opp = this.evaluatePosition(position);
      if (opp && opp.netProfitUsd.gte(this.minProfitUsd)) {
        opportunities.push(opp);
      }
    }

    opportunities.sort((a, b) => b.netProfitUsd.minus(a.netProfitUsd).toNumber());

    if (opportunities.length > 0) {
      log.info(
        `Found ${opportunities.length} profitable opportunities. Best: $${opportunities[0].netProfitUsd.toFixed(2)}`
      );
    }

    return opportunities;
  }

  private evaluatePosition(position: Position): LiquidationOpportunity | null {
    if (position.healthFactor.gte(1)) return null;
    if (position.debt.length === 0 || position.collateral.length === 0) return null;
    // Filter positions where collateral has no price data — can't liquidate profitably
    if (position.totalCollateralUsd.lt(0.01)) return null;

    const protocolConfig = PROTOCOL_CONFIGS[position.protocol];
    const bonusPct = protocolConfig.liquidationBonusBps / 10000;

    // Take the largest debt asset to repay
    const debtToRepay = position.debt.reduce((max, d) =>
      d.valueUsd.gt(max.valueUsd) ? d : max
    );

    // Take the largest collateral asset to receive
    const collateralToReceive = position.collateral.reduce((max, c) =>
      c.valueUsd.gt(max.valueUsd) ? c : max
    );

    // Estimated collateral received = debt repaid * (1 + bonus)
    const collateralReceived = debtToRepay.valueUsd.times(1 + bonusPct);
    const grossProfit = collateralReceived.minus(debtToRepay.valueUsd);

    // Estimate gas cost (~5000 lamports * SOL price, rough estimate)
    const estimatedGasCost = new BigNumber(0.001); // ~$0.001 on Solana

    const netProfit = grossProfit.minus(estimatedGasCost);

    // Priority scoring: lower health factor + higher profit = higher priority
    const healthUrgency = new BigNumber(1).minus(position.healthFactor).times(100);
    const profitScore = netProfit.times(10);
    const priority = healthUrgency.plus(profitScore).toNumber();

    return {
      position,
      debtToRepay,
      collateralToReceive,
      estimatedProfitUsd: grossProfit,
      estimatedGasCost,
      netProfitUsd: netProfit,
      liquidationBonusPct: bonusPct * 100,
      priority,
      timestamp: Date.now(),
    };
  }
}
