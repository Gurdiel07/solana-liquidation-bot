import dotenv from "dotenv";
import { BotConfig, BotMode } from "../types";
import {
  DEFAULT_MAX_GAS_LAMPORTS,
  DEFAULT_MIN_PROFIT_USD,
  DEFAULT_SCAN_INTERVAL_MS,
  DEFAULT_MAX_SINGLE_LIQUIDATION_USD,
  DEFAULT_MIN_COVERAGE_RATIO,
  DEFAULT_MAX_DAILY_LOSS_USD,
  DEFAULT_WATCHLIST_HF_THRESHOLD,
  DEFAULT_MAX_WS_SUBSCRIPTIONS,
} from "./constants";

dotenv.config();

const VALID_MODES: BotMode[] = ["dry-run", "simulate", "live"];

function requireEnv(key: string): string {
  const value = process.env[key];
  if (!value) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
  return value;
}

export function loadConfig(): BotConfig {
  const useDevnet = process.env.USE_DEVNET === "true";

  const rawMode = (process.env.BOT_MODE ?? "dry-run").toLowerCase();
  const mode: BotMode = VALID_MODES.includes(rawMode as BotMode)
    ? (rawMode as BotMode)
    : "dry-run";

  const defaultRpc = useDevnet
    ? "https://api.devnet.solana.com"
    : "https://api.mainnet-beta.solana.com";

  const defaultWs = useDevnet
    ? "wss://api.devnet.solana.com"
    : "wss://api.mainnet-beta.solana.com";

  const walletPrivateKey =
    mode === "live"
      ? requireEnv("BOT_WALLET_PRIVATE_KEY")
      : process.env.BOT_WALLET_PRIVATE_KEY || "";

  const liquidatorMarginfiAccount =
    mode === "simulate"
      ? process.env.SIMULATE_LIQUIDATOR_ACCOUNT ||
        process.env.LIQUIDATOR_MARGINFI_ACCOUNT ||
        undefined
      : process.env.LIQUIDATOR_MARGINFI_ACCOUNT || undefined;

  return {
    rpcUrl: process.env.HELIUS_RPC_URL || process.env.SOLANA_RPC_URL || defaultRpc,
    wsUrl: process.env.HELIUS_WS_URL || process.env.SOLANA_WS_URL || defaultWs,
    walletPrivateKey,
    minProfitUsd: parseFloat(process.env.MIN_PROFIT_USD || String(DEFAULT_MIN_PROFIT_USD)),
    maxGasLamports: parseInt(process.env.MAX_GAS_LAMPORTS || String(DEFAULT_MAX_GAS_LAMPORTS)),
    scanIntervalMs: parseInt(process.env.SCAN_INTERVAL_MS || String(DEFAULT_SCAN_INTERVAL_MS)),
    useDevnet,
    mode,
    telegramBotToken: process.env.TELEGRAM_BOT_TOKEN,
    telegramChatId: process.env.TELEGRAM_CHAT_ID,
    jitoBlockEngineUrl: process.env.JITO_BLOCK_ENGINE_URL,
    jitoTipLamports: parseInt(process.env.JITO_TIP_LAMPORTS || "10000"),

    maxSingleLiquidationUsd: parseFloat(
      process.env.MAX_SINGLE_LIQUIDATION_USD || String(DEFAULT_MAX_SINGLE_LIQUIDATION_USD)
    ),
    minCoverageRatio: parseFloat(
      process.env.MIN_COVERAGE_RATIO || String(DEFAULT_MIN_COVERAGE_RATIO)
    ),
    maxDailyLossUsd: parseFloat(
      process.env.MAX_DAILY_LOSS_USD || String(DEFAULT_MAX_DAILY_LOSS_USD)
    ),
    liquidatorMarginfiAccount,

    watchlistHfThreshold: parseFloat(
      process.env.WATCHLIST_HF_THRESHOLD || String(DEFAULT_WATCHLIST_HF_THRESHOLD)
    ),
    maxWsSubscriptions: parseInt(
      process.env.MAX_WS_SUBSCRIPTIONS || String(DEFAULT_MAX_WS_SUBSCRIPTIONS)
    ),
    jupiterApiKey: process.env.JUPITER_API_KEY || undefined,
    customAltAddress: process.env.CUSTOM_ALT_ADDRESS || undefined,
  };
}
