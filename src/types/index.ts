import { PublicKey } from "@solana/web3.js";
import BigNumber from "bignumber.js";

// ─── Protocols ───

export enum Protocol {
  SOLEND = "solend",
  MARGINFI = "marginfi",
  KAMINO = "kamino",
  DRIFT = "drift",
}

export interface ProtocolConfig {
  name: Protocol;
  programId: PublicKey;
  liquidationBonusBps: number; // basis points (100 = 1%)
  minHealthFactor: BigNumber;
}

// ─── Positions ───

export interface Position {
  id: string;
  protocol: Protocol;
  owner: PublicKey;
  accountAddress: PublicKey;

  collateral: AssetAmount[];
  debt: AssetAmount[];

  healthFactor: BigNumber;
  totalCollateralUsd: BigNumber;
  totalDebtUsd: BigNumber;

  lastUpdated: number;
}

export interface AssetAmount {
  mint: PublicKey;
  symbol: string;
  amount: BigNumber;
  decimals: number;
  priceUsd: BigNumber;
  valueUsd: BigNumber;
}

// ─── Liquidation Opportunities ───

export interface LiquidationOpportunity {
  position: Position;
  debtToRepay: AssetAmount;
  collateralToReceive: AssetAmount;
  estimatedProfitUsd: BigNumber;
  estimatedGasCost: BigNumber;
  netProfitUsd: BigNumber;
  liquidationBonusPct: number;
  /** totalCollateralUsd / totalDebtUsd — values < 0.5 indicate uncertain pricing */
  collateralCoverageRatio: BigNumber;
  /** Estimated flash loan fee (0.05% of debt) factored into netProfitUsd */
  flashLoanFeeUsd?: BigNumber;
  priority: number; // higher = more urgent
  timestamp: number;
}

// ─── Bot Mode ───

export type BotMode = "dry-run" | "simulate" | "live";

// ─── Transaction Results ───

export enum TxStatus {
  PENDING = "pending",
  SUBMITTED = "submitted",
  CONFIRMED = "confirmed",
  FAILED = "failed",
  SIMULATED = "simulated",
}

export interface LiquidationResult {
  opportunity: LiquidationOpportunity;
  txSignature: string | null;
  status: TxStatus;
  actualProfitUsd: BigNumber | null;
  gasUsed: number;
  error: string | null;
  executedAt: number;
  simulationLogs?: string[];
  simulationUnitsConsumed?: number;
  useFlashLoan?: boolean;
  bundleId?: string;
}

// ─── Bot State ───

export interface BotStats {
  startedAt: number;
  totalScans: number;
  positionsMonitored: number;
  opportunitiesFound: number;
  liquidationsAttempted: number;
  liquidationsSuccessful: number;
  totalProfitUsd: BigNumber;
  totalGasSpentUsd: BigNumber;
}

// ─── Config ───

export interface BotConfig {
  rpcUrl: string;
  wsUrl: string;
  walletPrivateKey: string;
  minProfitUsd: number;
  maxGasLamports: number;
  scanIntervalMs: number;
  useDevnet: boolean;
  mode: BotMode;
  telegramBotToken?: string;
  telegramChatId?: string;
  jitoBlockEngineUrl?: string;
  jitoTipLamports: number;

  // WebSocket monitor & watchlist
  watchlistHfThreshold: number;
  maxWsSubscriptions: number;

  // Safe-start guards (only enforced when mode=live)
  maxSingleLiquidationUsd: number;
  minCoverageRatio: number;
  maxDailyLossUsd: number;
  liquidatorMarginfiAccount?: string;
  jupiterApiKey?: string;
  customAltAddress?: string;
}
