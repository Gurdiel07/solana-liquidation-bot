import { loadConfig } from "./config";
import { Scanner } from "./scanner";
import { Analyzer } from "./analyzer";
import { Executor } from "./executor";
import { RiskManager } from "./risk";
import { BotStats, TxStatus } from "./types";
import BigNumber from "bignumber.js";
import { checkRpcHealth, getSOLBalance } from "./utils/rpc";
import { notifyBotStarted, notifyLiquidationSuccess, notifyLiquidationFailed } from "./utils/notifications";
import { createModuleLogger } from "./utils/logger";

const log = createModuleLogger("MAIN");

async function main() {
  log.info("=== SOLANA LIQUIDATION BOT ===");
  log.info("Initializing...");

  const config = loadConfig();

  if (config.dryRun) {
    log.info("*** DRY-RUN MODE — no transactions will be sent ***");
  }

  // Preflight checks
  const rpcOk = await checkRpcHealth(config);
  if (!rpcOk) {
    log.error("RPC health check failed. Exiting.");
    process.exit(1);
  }

  if (!config.dryRun) {
    const solBalance = await getSOLBalance(config);
    log.info(`Wallet SOL balance: ${solBalance.toFixed(4)} SOL`);

    if (solBalance < 0.01) {
      log.error("Wallet SOL balance too low for gas fees. Need at least 0.01 SOL.");
      process.exit(1);
    }
  }

  const scanner = new Scanner(config);
  const analyzer = new Analyzer(config);
  const riskManager = new RiskManager(config);

  let executor: Executor | null = null;
  if (!config.dryRun) {
    executor = new Executor(config);
    await executor.initialize();
  }

  const stats: BotStats = {
    startedAt: Date.now(),
    totalScans: 0,
    positionsMonitored: 0,
    opportunitiesFound: 0,
    liquidationsAttempted: 0,
    liquidationsSuccessful: 0,
    totalProfitUsd: new BigNumber(0),
    totalGasSpentUsd: new BigNumber(0),
  };

  await notifyBotStarted(config);

  // Periodic stats logging
  setInterval(() => {
    const uptime = Math.round((Date.now() - stats.startedAt) / 60000);
    log.info(
      `[STATS] Uptime: ${uptime}m | Scans: ${stats.totalScans} | ` +
      `Opportunities: ${stats.opportunitiesFound} | ` +
      `Liquidations: ${stats.liquidationsSuccessful}/${stats.liquidationsAttempted} | ` +
      `Profit: $${stats.totalProfitUsd.toFixed(2)}`
    );
    riskManager.cleanup();
  }, 60_000);

  // Main loop
  await scanner.startLoop(config.scanIntervalMs, async (positions) => {
    stats.totalScans++;
    stats.positionsMonitored = positions.length;

    const opportunities = analyzer.analyze(positions);
    stats.opportunitiesFound += opportunities.length;

    for (const opp of opportunities) {
      if (!riskManager.shouldExecute(opp)) continue;

      if (config.dryRun) {
        log.info(
          `[DRY-RUN] Would liquidate ${opp.position.id} — ` +
          `debt: $${opp.debtToRepay.valueUsd.toFixed(2)}, ` +
          `collateral: $${opp.collateralToReceive.valueUsd.toFixed(2)}, ` +
          `est. profit: $${opp.netProfitUsd.toFixed(2)}, ` +
          `coverage: ${opp.collateralCoverageRatio.toFixed(3)}` +
          (opp.collateralCoverageRatio.lt(0.5) ? " ⚠ uncertain (coverage < 0.5)" : "")
        );
        stats.liquidationsAttempted++;
        continue;
      }

      riskManager.markAttempted(opp.position.id);
      stats.liquidationsAttempted++;

      const result = await executor!.execute(opp);

      if (result.status === TxStatus.CONFIRMED && result.actualProfitUsd) {
        stats.liquidationsSuccessful++;
        stats.totalProfitUsd = stats.totalProfitUsd.plus(result.actualProfitUsd);
        await notifyLiquidationSuccess(config, result);
      } else {
        await notifyLiquidationFailed(config, result);
      }

      riskManager.markCompleted();
    }
  });
}

// Graceful shutdown
process.on("SIGINT", () => {
  log.info("Shutting down...");
  process.exit(0);
});

process.on("SIGTERM", () => {
  log.info("Shutting down...");
  process.exit(0);
});

main().catch((err) => {
  log.error(`Fatal error: ${err}`);
  process.exit(1);
});
