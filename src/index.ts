import { loadConfig } from "./config";
import { Scanner } from "./scanner";
import { Analyzer } from "./analyzer";
import { Executor } from "./executor";
import { RiskManager } from "./risk";
import { WebSocketMonitor } from "./scanner/websocket-monitor";
import { BotConfig, BotStats, LiquidationOpportunity, Position, TxStatus } from "./types";
import BigNumber from "bignumber.js";
import { checkRpcHealth, getSOLBalance, getConnection } from "./utils/rpc";
import {
  notifyBotStarted,
  notifyLiquidationSuccess,
  notifyLiquidationFailed,
  sendTelegramMessage,
} from "./utils/notifications";
import { createModuleLogger } from "./utils/logger";

const log = createModuleLogger("MAIN");

// ─── Safe-start guard state ───

interface SafeStartState {
  dailyGasLossUsd: BigNumber;
  dailyResetAt: number;
  paused: boolean;
}

function newSafeStartState(): SafeStartState {
  return {
    dailyGasLossUsd: new BigNumber(0),
    dailyResetAt: nextMidnightUtc(),
    paused: false,
  };
}

function nextMidnightUtc(): number {
  const now = new Date();
  const tomorrow = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
  return tomorrow.getTime();
}

function checkDailyReset(state: SafeStartState): void {
  if (Date.now() >= state.dailyResetAt) {
    state.dailyGasLossUsd = new BigNumber(0);
    state.dailyResetAt = nextMidnightUtc();
    state.paused = false;
    log.info("[SAFE] Daily loss counter reset");
  }
}

function passesSafeStartGuards(
  config: BotConfig,
  opp: LiquidationOpportunity,
  state: SafeStartState
): { ok: boolean; reason?: string } {
  if (config.mode !== "live") return { ok: true };

  checkDailyReset(state);

  if (state.paused) {
    return { ok: false, reason: "Bot paused — daily loss limit reached" };
  }

  if (opp.debtToRepay.valueUsd.gt(config.maxSingleLiquidationUsd)) {
    return {
      ok: false,
      reason: `Debt $${opp.debtToRepay.valueUsd.toFixed(2)} exceeds MAX_SINGLE_LIQUIDATION_USD ($${config.maxSingleLiquidationUsd})`,
    };
  }

  if (opp.collateralCoverageRatio.lt(config.minCoverageRatio)) {
    return {
      ok: false,
      reason: `Coverage ${opp.collateralCoverageRatio.toFixed(3)} below MIN_COVERAGE_RATIO (${config.minCoverageRatio})`,
    };
  }

  return { ok: true };
}

async function recordFailedGas(
  config: BotConfig,
  state: SafeStartState,
  gasLamports: number
): Promise<void> {
  const SOL_PRICE_ESTIMATE = 150;
  const gasUsd = new BigNumber(gasLamports).div(1e9).times(SOL_PRICE_ESTIMATE);
  state.dailyGasLossUsd = state.dailyGasLossUsd.plus(gasUsd);

  if (state.dailyGasLossUsd.gte(config.maxDailyLossUsd)) {
    state.paused = true;
    const msg =
      `🛑 *BOT PAUSED* — Daily gas loss $${state.dailyGasLossUsd.toFixed(2)} ` +
      `exceeded MAX_DAILY_LOSS_USD ($${config.maxDailyLossUsd}). ` +
      `Will resume at next UTC midnight.`;
    log.error(msg.replace(/[*]/g, ""));
    await sendTelegramMessage(config, msg);
  }
}

function logSafeStartLimits(config: BotConfig): void {
  if (config.mode !== "live") return;

  log.info("─── Safe-start guards (LIVE MODE) ───");
  log.info(`  MAX_SINGLE_LIQUIDATION_USD: $${config.maxSingleLiquidationUsd}`);
  log.info(`  MIN_COVERAGE_RATIO:         ${config.minCoverageRatio}`);
  log.info(`  MAX_DAILY_LOSS_USD:         $${config.maxDailyLossUsd}`);
  if (config.liquidatorMarginfiAccount) {
    log.info(`  LIQUIDATOR_MARGINFI_ACCOUNT: ${config.liquidatorMarginfiAccount.slice(0, 12)}...`);
  }
  log.info("─────────────────────────────────────");
}

// ─── Main ───

async function main() {
  log.info("=== SOLANA LIQUIDATION BOT ===");
  log.info("Initializing...");

  const config = loadConfig();

  const MODE_BANNERS: Record<string, string> = {
    "dry-run":  "*** DRY-RUN MODE — no transactions will be built or sent ***",
    simulate:   "*** SIMULATE MODE — transactions built and simulated against mainnet (not sent) ***",
    live:       "*** LIVE MODE — real transactions will be sent ***",
  };
  log.info(MODE_BANNERS[config.mode]);
  logSafeStartLimits(config);

  // Preflight checks
  const rpcOk = await checkRpcHealth(config);
  if (!rpcOk) {
    log.error("RPC health check failed. Exiting.");
    process.exit(1);
  }

  if (config.mode === "live") {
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
  const safeState = newSafeStartState();

  let executor: Executor | null = null;
  if (config.mode !== "dry-run") {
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

  let wsAlerts = 0;

  // ─── Shared opportunity handler ───

  async function processOpportunity(opp: LiquidationOpportunity, source: string): Promise<void> {
    if (!riskManager.shouldExecute(opp)) return;

    const guard = passesSafeStartGuards(config, opp, safeState);
    if (!guard.ok) {
      log.info(`[SAFE] Skipped ${opp.position.id}: ${guard.reason}`);
      return;
    }

    if (config.mode === "dry-run") {
      log.info(
        `[DRY-RUN] Would liquidate ${opp.position.id} — ` +
        `debt: $${opp.debtToRepay.valueUsd.toFixed(2)}, ` +
        `collateral: $${opp.collateralToReceive.valueUsd.toFixed(2)}, ` +
        `est. profit: $${opp.netProfitUsd.toFixed(2)}, ` +
        `coverage: ${opp.collateralCoverageRatio.toFixed(3)}` +
        (opp.collateralCoverageRatio.lt(0.5) ? " ⚠ uncertain (coverage < 0.5)" : "") +
        ` [${source}]`
      );
      stats.liquidationsAttempted++;
      return;
    }

    riskManager.markAttempted(opp.position.id);
    stats.liquidationsAttempted++;

    const result = await executor!.execute(opp);

    if (result.status === TxStatus.SIMULATED) {
      stats.liquidationsSuccessful++;
      log.info(
        `[SIMULATE] Instruction structure validated for ${opp.position.id} ` +
        `(${result.simulationUnitsConsumed ?? "?"} CU)` +
        (result.error ? ` [expected: ${result.error}]` : "") +
        ` [${source}]`
      );
    } else if (result.status === TxStatus.CONFIRMED && result.actualProfitUsd) {
      stats.liquidationsSuccessful++;
      stats.totalProfitUsd = stats.totalProfitUsd.plus(result.actualProfitUsd);
      await notifyLiquidationSuccess(config, result);
    } else {
      stats.totalGasSpentUsd = stats.totalGasSpentUsd.plus(
        new BigNumber(result.gasUsed).div(1e9).times(150)
      );
      await recordFailedGas(config, safeState, result.gasUsed || config.maxGasLamports);
      await notifyLiquidationFailed(config, result);
    }

    riskManager.markCompleted();
  }

  async function handlePositions(positions: Position[], source: string): Promise<void> {
    const opportunities = analyzer.analyze(positions);
    stats.opportunitiesFound += opportunities.length;

    for (const opp of opportunities) {
      await processOpportunity(opp, source);
    }
  }

  // ─── WebSocket monitor ───

  const connection = getConnection(config);
  const wsMonitor = new WebSocketMonitor(
    connection,
    scanner.accountParser,
    (position: Position) => {
      wsAlerts++;
      log.info(
        `[WS_ALERT] Real-time liquidation alert: ${position.id} (HF=${position.healthFactor.toFixed(4)})`
      );
      handlePositions([position], "WS_ALERT").catch((err) =>
        log.error(`[WS_ALERT] Pipeline error: ${err}`)
      );
    },
    config.watchlistHfThreshold,
    config.maxWsSubscriptions,
    scanner.watchlist
  );

  log.info(
    `WebSocket monitor initialized (threshold: ${config.watchlistHfThreshold}, ` +
    `max subscriptions: ${config.maxWsSubscriptions})`
  );

  await notifyBotStarted(config);

  // Periodic stats logging
  setInterval(() => {
    const uptime = Math.round((Date.now() - stats.startedAt) / 60000);
    log.info(
      `[STATS] Uptime: ${uptime}m | Scans: ${stats.totalScans} | ` +
      `Opportunities: ${stats.opportunitiesFound} | ` +
      `Liquidations: ${stats.liquidationsSuccessful}/${stats.liquidationsAttempted} | ` +
      `Profit: $${stats.totalProfitUsd.toFixed(2)} | ` +
      `WS subscriptions: ${wsMonitor.activeSubscriptions} | ` +
      `Watchlist: ${scanner.watchlist.size()} | WS alerts: ${wsAlerts}` +
      (config.mode === "live" ? ` | DailyLoss: $${safeState.dailyGasLossUsd.toFixed(2)}` : "")
    );
    riskManager.cleanup();
  }, 60_000);

  // Main scan loop (discovery) + WebSocket sync
  await scanner.startLoop(config.scanIntervalMs, async (positions) => {
    stats.totalScans++;
    stats.positionsMonitored = positions.length;

    await handlePositions(positions, "POLL");

    wsMonitor.syncWithWatchlist();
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
