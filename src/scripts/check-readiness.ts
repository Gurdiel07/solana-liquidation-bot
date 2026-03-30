import { loadConfig } from "../config";
import { getConnection, getWallet, getSOLBalance, checkRpcHealth } from "../utils/rpc";
import { initPriceFeed, getTokenPriceUsd } from "../utils/price-feed";
import { TOKEN_MINTS, SOL_PRICE_ESTIMATE_USD, MIN_SOL_BALANCE_WARNING } from "../config/constants";
import { createModuleLogger } from "../utils/logger";

const log = createModuleLogger("CHECK");

interface CheckResult {
  name: string;
  ok: boolean;
  detail: string;
}

async function runChecks(): Promise<void> {
  log.info("=== LIVE READINESS CHECK ===\n");

  const config = loadConfig();
  const results: CheckResult[] = [];

  // 1. Bot mode
  results.push({
    name: "Bot Mode",
    ok: true,
    detail: `Current mode: ${config.mode}`,
  });

  // 2. RPC health
  try {
    const ok = await checkRpcHealth(config);
    results.push({ name: "RPC Health", ok, detail: ok ? "Connected" : "UNREACHABLE" });
  } catch (err: any) {
    results.push({ name: "RPC Health", ok: false, detail: err.message });
  }

  // 3. Wallet
  let walletOk = false;
  let balanceSol = 0;
  try {
    const w = getWallet(config);
    balanceSol = await getSOLBalance(config);
    const balanceUsd = balanceSol * SOL_PRICE_ESTIMATE_USD;
    walletOk = balanceSol >= MIN_SOL_BALANCE_WARNING;

    const costPerTxSol = (config.maxGasLamports + config.jitoTipLamports) / 1e9;
    const estTx = costPerTxSol > 0 ? Math.floor(balanceSol / costPerTxSol) : 0;

    results.push({
      name: "Wallet",
      ok: walletOk,
      detail: walletOk
        ? `${w.publicKey.toBase58().slice(0, 12)}... | ${balanceSol.toFixed(4)} SOL (~$${balanceUsd.toFixed(2)}) | ~${estTx} TXs`
        : balanceSol > 0
          ? `${balanceSol.toFixed(4)} SOL — below ${MIN_SOL_BALANCE_WARNING} SOL safety threshold`
          : "NO BALANCE",
    });
  } catch (err: any) {
    results.push({
      name: "Wallet",
      ok: false,
      detail: config.mode === "live" ? `NOT CONFIGURED: ${err.message}` : `Temp keypair (${config.mode} mode)`,
    });
  }

  // 4. MarginFi account
  const mfiAcct = config.liquidatorMarginfiAccount;
  results.push({
    name: "MarginFi Account",
    ok: !!mfiAcct,
    detail: mfiAcct
      ? `${mfiAcct.slice(0, 12)}...`
      : "NOT SET (will auto-discover in simulate; required for live)",
  });

  // 5. Pyth price feed
  try { initPriceFeed(); } catch { /* ignore */ }
  try {
    const solPrice = await getTokenPriceUsd(TOKEN_MINTS.SOL);
    const usdcPrice = await getTokenPriceUsd(TOKEN_MINTS.USDC);
    const pricesOk = solPrice.gt(0) && usdcPrice.gt(0);
    results.push({
      name: "Pyth Prices",
      ok: pricesOk,
      detail: pricesOk
        ? `SOL=$${solPrice.toFixed(2)} USDC=$${usdcPrice.toFixed(4)}`
        : `SOL=$${solPrice.toFixed(2)} USDC=$${usdcPrice.toFixed(4)} — some feeds missing`,
    });
  } catch (err: any) {
    results.push({ name: "Pyth Prices", ok: false, detail: err.message });
  }

  // 6. Jito endpoint
  const jitoUrl = config.jitoBlockEngineUrl;
  if (jitoUrl) {
    try {
      const resp = await fetch(`${jitoUrl}/api/v1/bundles`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getBundleStatuses", params: [[]] }),
        signal: AbortSignal.timeout(5000),
      });
      const ok = resp.status < 500;
      results.push({
        name: "Jito Block Engine",
        ok,
        detail: ok ? `${jitoUrl} (status ${resp.status})` : `UNREACHABLE (status ${resp.status})`,
      });
    } catch (err: any) {
      results.push({ name: "Jito Block Engine", ok: false, detail: `UNREACHABLE: ${err.message}` });
    }
  } else {
    results.push({ name: "Jito Block Engine", ok: false, detail: "NOT CONFIGURED (JITO_BLOCK_ENGINE_URL)" });
  }

  // 7. Safe-start guards
  results.push({
    name: "Safe-Start Guards",
    ok: true,
    detail:
      `MAX_SINGLE_LIQ=$${config.maxSingleLiquidationUsd} | ` +
      `MAX_DAILY_LOSS=$${config.maxDailyLossUsd} | ` +
      `MIN_COVERAGE=${config.minCoverageRatio} | ` +
      `MIN_PROFIT=$${config.minProfitUsd}`,
  });

  // Print results
  log.info("");
  let allOk = true;
  for (const r of results) {
    const icon = r.ok ? "OK" : "FAIL";
    const logFn = r.ok ? "info" : "warn";
    log[logFn](`  [${icon}] ${r.name}: ${r.detail}`);
    if (!r.ok) allOk = false;
  }

  log.info("");
  if (allOk) {
    log.info("=== ALL CHECKS PASSED — Ready for live mode ===");
  } else {
    log.warn("=== SOME CHECKS FAILED — Review above before going live ===");
  }
}

runChecks().catch((err) => {
  log.error(`Readiness check crashed: ${err}`);
  process.exit(1);
});
