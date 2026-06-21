import { loadConfig } from "./config";
import { Scanner } from "./scanner";
import { Analyzer } from "./analyzer";
import { Executor, ExecuteOptions } from "./executor";
import { RiskManager } from "./risk";
import { WebSocketMonitor } from "./scanner/websocket-monitor";
import { BotConfig, BotStats, LiquidationOpportunity, Position, Protocol, TxStatus } from "./types";
import BigNumber from "bignumber.js";
import { checkRpcHealth, getSOLBalance, getConnection } from "./utils/rpc";
import {
  notifyBotStarted,
  notifyLiquidationSuccess,
  notifyLiquidationFailed,
  sendTelegramMessage,
} from "./utils/notifications";
import { createModuleLogger } from "./utils/logger";
import { SOL_PRICE_ESTIMATE_USD, MIN_SOL_BALANCE_WARNING } from "./config/constants";

const log = createModuleLogger("MAIN");

// ─── Safe-start guard state ───

interface SafeStartState {
  dailyGasLossUsd: BigNumber;
  dailyProfitUsd: BigNumber;
  dailySuccesses: number;
  dailyFailures: number;
  dailyResetAt: number;
  paused: boolean;
}

function newSafeStartState(): SafeStartState {
  return {
    dailyGasLossUsd: new BigNumber(0),
    dailyProfitUsd: new BigNumber(0),
    dailySuccesses: 0,
    dailyFailures: 0,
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
    state.dailyProfitUsd = new BigNumber(0);
    state.dailySuccesses = 0;
    state.dailyFailures = 0;
    state.dailyResetAt = nextMidnightUtc();
    state.paused = false;
    log.info("[SAFE] Daily counters reset");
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
  const gasUsd = new BigNumber(gasLamports).div(1e9).times(SOL_PRICE_ESTIMATE_USD);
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
    const balanceUsd = solBalance * SOL_PRICE_ESTIMATE_USD;
    const costPerTxSol = (config.maxGasLamports + config.jitoTipLamports) / 1e9;
    const estTxCount = costPerTxSol > 0 ? Math.floor(solBalance / costPerTxSol) : 0;

    log.info(
      `[LIVE] Wallet balance: ${solBalance.toFixed(4)} SOL (~$${balanceUsd.toFixed(2)}) — ` +
      `sufficient for ~${estTxCount} transactions (gas+tip: ${costPerTxSol.toFixed(6)} SOL each)`
    );

    if (solBalance < MIN_SOL_BALANCE_WARNING) {
      log.warn(
        `[LIVE] WARNING: Wallet balance ${solBalance.toFixed(4)} SOL is below ` +
        `${MIN_SOL_BALANCE_WARNING} SOL safety threshold. Consider funding the wallet.`
      );
    }

    if (solBalance < 0.005) {
      log.error("[LIVE] Wallet SOL balance too low for any transactions. Exiting.");
      process.exit(1);
    }
  }

  const scanner = new Scanner(config);
  const analyzer = new Analyzer(config);
  const riskManager = new RiskManager(config);
  const safeState = newSafeStartState();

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

  let executor: Executor | null = null;
  if (config.mode !== "dry-run") {
    executor = new Executor(config);
    await executor.initialize();
    executor.onBundleLanded = (result) => {
      stats.liquidationsSuccessful++;
      safeState.dailySuccesses++;
      const profitUsd = result.actualProfitUsd ?? new BigNumber(0);
      stats.totalProfitUsd = stats.totalProfitUsd.plus(profitUsd);
      log.info(
        `[LANDED] Liquidation CONFIRMED on-chain | Profit: $${profitUsd.toFixed(2)} | ` +
        `TX: ${result.txSignature ?? result.bundleId ?? "?"}`
      );
      notifyLiquidationSuccess(config, result).catch(() => {});
    };
  }

  let wsAlerts = 0;
  const deprecatedAccountBlocklist = new Set<string>();
  const inFlightPositions = new Set<string>();
  const noRouteCooldown = new Map<string, number>();
  const NO_ROUTE_COOLDOWN_MS = 10 * 60_000;

  // ─── Shared opportunity handler ───

  async function processOpportunity(opp: LiquidationOpportunity, source: string): Promise<void> {
    const posKey = opp.position.accountAddress.toBase58();
    if (deprecatedAccountBlocklist.has(posKey)) return;
    if (inFlightPositions.has(posKey)) return;
    const cooldownUntil = noRouteCooldown.get(posKey);
    if (cooldownUntil && Date.now() < cooldownUntil) return;
    if (!riskManager.shouldExecute(opp)) return;

    inFlightPositions.add(posKey);
    try {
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

      const execOpts: ExecuteOptions | undefined =
        source === "WS_ALERT_CRITICAL"
          ? { priorityFeeMultiplier: 1.8, jitoTipMultiplier: 2.0, label: "FASTLANE" }
          : source === "WS_ALERT"
            ? { priorityFeeMultiplier: 1.25, jitoTipMultiplier: 1.25, label: "FASTLANE" }
            : undefined;

      const result = await executor!.execute(opp, execOpts);

      if (result.status === TxStatus.SIMULATED) {
        stats.liquidationsSuccessful++;
        log.info(
          `[SIMULATE] Instruction structure validated for ${opp.position.id} ` +
          `(${result.simulationUnitsConsumed ?? "?"} CU)` +
          (result.error ? ` [expected: ${result.error}]` : "") +
          ` [${source}]`
        );
      } else if (result.status === TxStatus.SUBMITTED) {
        log.info(
          `[LIVE] Bundle submitted for ${opp.position.id} | ` +
          `est. profit: $${opp.netProfitUsd.toFixed(2)} | ` +
          `bundle: ${result.bundleId?.slice(0, 16)}... (awaiting confirmation)`
        );
      } else if (result.status === TxStatus.CONFIRMED) {
        stats.liquidationsSuccessful++;
        safeState.dailySuccesses++;

        const gasLamports = result.gasUsed || 0;
        const gasSol = gasLamports / 1e9;
        const gasUsd = new BigNumber(gasSol).times(SOL_PRICE_ESTIMATE_USD);
        const tipSol = config.jitoTipLamports / 1e9;
        const tipUsd = new BigNumber(tipSol).times(SOL_PRICE_ESTIMATE_USD);
        const profitUsd = result.actualProfitUsd ?? new BigNumber(0);
        const netUsd = profitUsd.minus(gasUsd).minus(tipUsd);

        stats.totalProfitUsd = stats.totalProfitUsd.plus(profitUsd);
        stats.totalGasSpentUsd = stats.totalGasSpentUsd.plus(gasUsd).plus(tipUsd);
        safeState.dailyProfitUsd = safeState.dailyProfitUsd.plus(netUsd);

        log.info(
          `[LIVE] Liquidation SUCCESS | Profit: $${profitUsd.toFixed(2)} | ` +
          `Gas: $${gasUsd.toFixed(4)} | Jito tip: $${tipUsd.toFixed(4)} | ` +
          `Net: $${netUsd.toFixed(2)} | ` +
          (result.useFlashLoan ? "Flash loan: YES | " : "") +
          `TX: ${result.txSignature ?? result.bundleId ?? "?"}`
        );
        await notifyLiquidationSuccess(config, result);
      } else {
        safeState.dailyFailures++;

        const noGasSpent =
          result.error?.startsWith("Pre-flight failed") ||
          result.error?.startsWith("Skipped:");
        if (noGasSpent) {
          log.warn(
            `[LIVE] Rejected: ${result.error} (no SOL spent)`
          );
          if (result.error?.includes("invalid/deprecated banks")) {
            deprecatedAccountBlocklist.add(posKey);
          }
          const nearMiss =
            opp.position.healthFactor.lt(1.05) &&
            (result.error?.includes("0x1780") ||
             result.error?.includes("ObligationHealthy") ||
             result.error?.includes("IllegalLiquidation") ||
             result.error?.includes("0xbbf"));
          if (nearMiss) {
            riskManager.clearCooldown(opp.position.id);
          }
        } else {
          if (result.error?.includes("No routes") || result.error?.includes("insufficient SOL for 2-step")) {
            noRouteCooldown.set(posKey, Date.now() + NO_ROUTE_COOLDOWN_MS);
            log.info(`[COOLDOWN] ${posKey.slice(0, 12)}... skipped for 10min (no route / low SOL)`);
          }
          const gasLamports = result.gasUsed || config.maxGasLamports;
          const gasUsd = new BigNumber(gasLamports).div(1e9).times(SOL_PRICE_ESTIMATE_USD);
          stats.totalGasSpentUsd = stats.totalGasSpentUsd.plus(gasUsd);
          log.error(
            `[LIVE] Liquidation FAILED | Reason: ${result.error} | ` +
            `Gas spent: $${gasUsd.toFixed(4)}`
          );
          await recordFailedGas(config, safeState, gasLamports);
        }
        await notifyLiquidationFailed(config, result);
      }

      riskManager.markCompleted();
    } finally {
      inFlightPositions.delete(posKey);
    }
  }

  async function handlePositions(positions: Position[], source: string): Promise<void> {
    const opportunities = analyzer.analyze(positions);
    stats.opportunitiesFound += opportunities.length;

    if (opportunities.length <= 1) {
      for (const opp of opportunities) {
        await processOpportunity(opp, source);
      }
    } else {
      const top = opportunities.slice(0, 10);
      log.info(
        `[PARALLEL] Processing top ${top.length} of ${opportunities.length} opportunities concurrently`
      );
      await Promise.allSettled(
        top.map((opp) => processOpportunity(opp, source))
      );
    }
  }

  // ─── WebSocket monitor ───

  const connection = getConnection(config);
  const wsMonitor = new WebSocketMonitor(
    connection,
    scanner.accountParser,
    (position: Position) => {
      wsAlerts++;
      const src = position.healthFactor.lte(1) ? "WS_ALERT_CRITICAL" : "WS_ALERT";
      log.info(
        `[WS_ALERT] Real-time liquidation alert: ${position.id} (HF=${position.healthFactor.toFixed(4)})`
      );
      handlePositions([position], src).catch((err) =>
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
    let statsLine =
      `[STATS] Uptime: ${uptime}m | Scans: ${stats.totalScans} | ` +
      `Opportunities: ${stats.opportunitiesFound} | ` +
      `Liquidations: ${stats.liquidationsSuccessful}/${stats.liquidationsAttempted} | ` +
      `Profit: $${stats.totalProfitUsd.toFixed(2)} | ` +
      `WS subs: ${wsMonitor.activeSubscriptions} | ` +
      `Watchlist: ${scanner.watchlist.size()} | WS alerts: ${wsAlerts}`;

    if (config.mode === "live") {
      statsLine +=
        ` | Daily: profit=$${safeState.dailyProfitUsd.toFixed(2)} ` +
        `ok=${safeState.dailySuccesses} fail=${safeState.dailyFailures} ` +
        `gas=$${safeState.dailyGasLossUsd.toFixed(2)} ` +
        `gasTotal=$${stats.totalGasSpentUsd.toFixed(2)}`;
    }

    log.info(statsLine);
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
