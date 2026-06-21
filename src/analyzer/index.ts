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
    if (position.totalCollateralUsd.lt(0.01)) return null;

    // Reject positions with broken mint addresses (system program, all-zeros)
    const SYSTEM_PROGRAM = "11111111111111111111111111111111";
    const hasInvalidMint = [...position.debt, ...position.collateral].some(
      (a) => {
        const m = a.mint.toBase58();
        return m === SYSTEM_PROGRAM || m.startsWith("11111111");
      }
    );
    if (hasInvalidMint) return null;

    // Reject positions with clearly broken data (unpriced-token overflow)
    const MAX_SANE_USD = new BigNumber(500_000_000);
    if (position.totalDebtUsd.gt(MAX_SANE_USD) || position.totalCollateralUsd.gt(MAX_SANE_USD)) {
      return null;
    }

    const protocolConfig = PROTOCOL_CONFIGS[position.protocol];
    const bonusPct = protocolConfig.liquidationBonusBps / 10000;

    // Take the largest SANE debt asset to repay (skip overflow entries)
    const saneDebts = position.debt.filter((d) => d.valueUsd.lt(MAX_SANE_USD));
    if (saneDebts.length === 0) return null;
    const debtToRepay = saneDebts.reduce((max, d) =>
      d.valueUsd.gt(max.valueUsd) ? d : max
    );

    // Take the largest collateral asset to receive
    const collateralToReceive = position.collateral.reduce((max, c) =>
      c.valueUsd.gt(max.valueUsd) ? c : max
    );

    // Skip unpriced key assets — prevents false positives and wasted execution.
    if (debtToRepay.priceUsd.lte(0) || collateralToReceive.priceUsd.lte(0)) {
      return null;
    }

    // Cap repayable amount by available collateral — can't seize more than exists
    const maxRepayable = BigNumber.min(
      debtToRepay.valueUsd,
      position.totalCollateralUsd.div(1 + bonusPct)
    );
    const grossProfit = maxRepayable.times(bonusPct);

    // Estimate gas cost (~5000 lamports * SOL price, rough estimate)
    const estimatedGasCost = new BigNumber(0.001); // ~$0.001 on Solana

    // Flash loan fee: ~0.05% of borrowed (debt) amount
    const flashLoanFee = maxRepayable.times(0.0005);

    const netProfit = grossProfit.minus(estimatedGasCost).minus(flashLoanFee);

    // Warn when most collateral may lack price data (coverage < 50% of debt)
    if (position.totalCollateralUsd.lt(debtToRepay.valueUsd.times(0.5))) {
      log.warn(
        `Position ${position.id}: totalCollateralUsd ($${position.totalCollateralUsd.toFixed(2)}) ` +
        `< 50% of debtToRepay ($${debtToRepay.valueUsd.toFixed(2)}). ` +
        `Much of the collateral may be in unpriced tokens — profit may be underestimated.`
      );
    }

    const collateralCoverageRatio = position.totalDebtUsd.gt(0)
      ? position.totalCollateralUsd.div(position.totalDebtUsd)
      : new BigNumber(0);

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
      collateralCoverageRatio,
      flashLoanFeeUsd: flashLoanFee,
      priority,
      timestamp: Date.now(),
    };
  }
}
