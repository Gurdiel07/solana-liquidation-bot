import { PublicKey } from "@solana/web3.js";
import BigNumber from "bignumber.js";
import { Protocol, ProtocolConfig } from "../types";

BigNumber.config({ DECIMAL_PLACES: 18, ROUNDING_MODE: BigNumber.ROUND_DOWN });

// ─── Protocol Configs ───

export const PROTOCOL_CONFIGS: Record<Protocol, ProtocolConfig> = {
  [Protocol.SOLEND]: {
    name: Protocol.SOLEND,
    programId: new PublicKey("So1endDq2YkqhipRh3WViPa8hFb7GyyiBJAGJ2VqDzz"),
    liquidationBonusBps: 500, // 5%
    minHealthFactor: new BigNumber(1),
  },
  [Protocol.MARGINFI]: {
    name: Protocol.MARGINFI,
    programId: new PublicKey("MFv2hWf31Z9kbCa1snEPYctwafyhdvnV7FZnsebVacA"),
    liquidationBonusBps: 500,
    minHealthFactor: new BigNumber(1),
  },
  [Protocol.KAMINO]: {
    name: Protocol.KAMINO,
    programId: new PublicKey("KLend2g3cP87ber6GYbSeMhTJnZELJUsuwx5xYDP5ac"),
    liquidationBonusBps: 500,
    minHealthFactor: new BigNumber(1),
  },
};

// ─── Known Token Mints ───

export const TOKEN_MINTS = {
  SOL: new PublicKey("So11111111111111111111111111111111111111112"),
  USDC: new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"),
  USDT: new PublicKey("Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"),
  BONK: new PublicKey("DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263"),
  JTO: new PublicKey("jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL"),
  MSOL: new PublicKey("mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So"),
  BSOL: new PublicKey("bSo13r4TkiE4KumL71LsHTPpL2euBYLFx6h9HP3piy1"),
  JITOSOL: new PublicKey("J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn"),
} as const;

export const TOKEN_DECIMALS: Record<string, number> = {
  SOL: 9,
  USDC: 6,
  USDT: 6,
  BONK: 5,
  JTO: 9,
  MSOL: 9,
  BSOL: 9,
  JITOSOL: 9,
};

// ─── Price Feed ───

export const PYTH_HERMES_URL = "https://hermes.pyth.network";
export const PRICE_STALENESS_SECS = 60;
export const PRICE_CACHE_TTL_MS = 10_000;

// ─── Bot Defaults ───

export const DEFAULT_SCAN_INTERVAL_MS = 2000;
export const DEFAULT_MIN_PROFIT_USD = 0.5;
export const DEFAULT_MAX_GAS_LAMPORTS = 50_000;
export const HEALTH_FACTOR_ALERT_THRESHOLD = new BigNumber(1.05);
export const HEALTH_FACTOR_LIQUIDATABLE = new BigNumber(1.0);
export const MAX_RETRIES = 3;
export const RETRY_DELAY_MS = 500;
