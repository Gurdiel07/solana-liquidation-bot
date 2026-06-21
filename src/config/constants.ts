import { PublicKey } from "@solana/web3.js";
import BigNumber from "bignumber.js";
import { Protocol, ProtocolConfig } from "../types";

BigNumber.config({ DECIMAL_PLACES: 18, ROUNDING_MODE: BigNumber.ROUND_DOWN });

// ─── Protocol Configs ───

export const PROTOCOL_CONFIGS: Record<Protocol, ProtocolConfig> = {
  [Protocol.SOLEND]: {
    name: Protocol.SOLEND,
    programId: new PublicKey("So1endDq2YkqhipRh3WViPa8hdiSpxWy6z3Z6tMCpAo"),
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
    programId: new PublicKey("KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD"),
    liquidationBonusBps: 500,
    minHealthFactor: new BigNumber(1),
  },
  [Protocol.DRIFT]: {
    name: Protocol.DRIFT,
    programId: new PublicKey("dRiftyHA39MWEi3m9aunc5MzRF1JYuBsbn6VPcn33UH"),
    liquidationBonusBps: 500,
    minHealthFactor: new BigNumber(1),
  },
};

// ─── Known Token Mints ───

export const TOKEN_MINTS = {
  // Core
  SOL: new PublicKey("So11111111111111111111111111111111111111112"),
  USDC: new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"),
  USDT: new PublicKey("Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"),
  // LSTs
  MSOL: new PublicKey("mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So"),
  BSOL: new PublicKey("bSo13r4TkiE4KumL71LsHTPpL2euBYLFx6h9HP3piy1"),
  JITOSOL: new PublicKey("J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn"),
  INF: new PublicKey("5oVNBeEEQvYi1cX3ir8Dx5n1P7pdxydbGF2X4TxVusJm"),
  // LST (Sanctum Liquid Staking Token — address confirmed from on-chain MarginFi banks)
  LST: new PublicKey("LSTxxxnJzKDFSLr4dUkPcmCf5VyryEqzPLz5j4bpxFp"),
  jupSOL: new PublicKey("jupSoLaHXQiZZTSfEWMTRRgpnyFm8f6sZdosWBjx93v"),
  // Coinbase Wrapped Bitcoin (cbBTC)
  cbBTC: new PublicKey("cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij"),
  // Sanctum CLOUD governance token
  CLOUD: new PublicKey("CLoUDKc4Ane7HeQcPpE3YHnznRxhMimJ4MyaUqyHFzAu"),
  // Solayer USD (sUSD) — yield-bearing stablecoin
  sUSD: new PublicKey("susdabGDNbhrnCa6ncrYo81u4s9GM8ecK2UwMyZiq4X"),
  // Memecoins / governance
  BONK: new PublicKey("DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263"),
  WIF: new PublicKey("EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm"),
  WEN: new PublicKey("WENWENvqqNya429ubCdR81ZmD69brwQaaBYY6p3LCpk"),
  SAMO: new PublicKey("7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU"),
  // DeFi protocol tokens
  JTO: new PublicKey("jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL"),
  JUP: new PublicKey("JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN"),
  PYTH: new PublicKey("HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3"),
  ORCA: new PublicKey("orcaEKTdK7LKz57vaAYr9QeNsVEPfiu6QeMU1kektZE"),
  RAY: new PublicKey("4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R"),
  MNDE: new PublicKey("MNDEFzGvMt87ueuHvVU9VcTqsAP5b3fTGPsHuuPA5ey"),
  HNT: new PublicKey("hntyVP6YFm1Hg25TN9WGLqM12b8TQmcknKrdu1oxWux"),
  STEP: new PublicKey("StepAscQoEioFxxWGnh2sLBDFp9d8rvKz2Yp39iDpyT"),
  BLZE: new PublicKey("BLZEEuZUBVqFhj8adcCFPJvPVCiCyVmh3hkJMrU8KuJA"),
  W: new PublicKey("85VBFQZC9TZkfaptBWjvUw7YbZjy52A6mjtPGjstQAmQ"),
  RENDER: new PublicKey("rndrizKT3MK1iimdxRdWabcF7Zg7AR5T4nud4EkHBof"),
  SHDW: new PublicKey("SHDWyBxihqiCj6YekG2GUr7wqKLeLAMK1gHZck9pL6y"),
  DUST: new PublicKey("DUSTawucrTsGU8hcqRdHDCbuYhCPADMLM2VcCb8VnFnQ"),
  // Stablecoins
  USDS: new PublicKey("USDSwr9ApdHk5bvJKMjzff41FfuX8bSxdKcR81vTwcA"),
  PYUSD: new PublicKey("2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo"),
  UXD: new PublicKey("7kbnvuGBxxj8AG9qp8Scn56muWGaRaFqxg1FsRp3PaFT"),
  // Wormhole-wrapped assets
  WBTC: new PublicKey("3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh"),
  WETH: new PublicKey("7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs"),
  TBTC: new PublicKey("6DNSN2BJsaPFdFFc1zP37kkeNe4Usc1Sqkzr9C9vPWcU"),
  // Zeus Network Bitcoin (1:1 BTC on Solana)
  zBTC: new PublicKey("zBTCug3er3tLyffELcvDNrKkCymbPWysGcWihESYfLg"),
} as const;

export const TOKEN_DECIMALS: Record<string, number> = {
  // Core
  SOL: 9,
  USDC: 6,
  USDT: 6,
  // LSTs
  MSOL: 9,
  BSOL: 9,
  JITOSOL: 9,
  INF: 9,
  LST: 9,
  jupSOL: 9,
  cbBTC: 8,
  CLOUD: 9,
  sUSD: 9,
  // Memecoins / governance
  BONK: 5,
  WIF: 6,
  // DeFi protocol tokens
  JTO: 9,
  JUP: 6,
  PYTH: 6,
  ORCA: 6,
  RAY: 6,
  MNDE: 9,
  HNT: 8,
  STEP: 9,
  // Stablecoins
  USDS: 6,
  PYUSD: 6,
  // Wormhole-wrapped assets
  WBTC: 8,
  WETH: 8,
  TBTC: 8,
};

// ─── Price Feed ───

export const PYTH_HERMES_URL = "https://hermes.pyth.network";
export const PRICE_STALENESS_SECS = 60;
export const PRICE_CACHE_TTL_MS = 10_000;

// ─── Bot Defaults ───

export const DEFAULT_SCAN_INTERVAL_MS = 60_000;
export const DEFAULT_WATCHLIST_HF_THRESHOLD = 1.2;
export const DEFAULT_MAX_WS_SUBSCRIPTIONS = 200;
export const DEFAULT_MIN_PROFIT_USD = 0.5;
export const DEFAULT_MAX_GAS_LAMPORTS = 50_000;

// Safe-start defaults — conservative limits for first live runs
export const DEFAULT_MAX_SINGLE_LIQUIDATION_USD = 100;
export const DEFAULT_MIN_COVERAGE_RATIO = 0.8;
export const DEFAULT_MAX_DAILY_LOSS_USD = 5;
export const SOL_PRICE_ESTIMATE_USD = 150;
export const MIN_SOL_BALANCE_WARNING = 0.05;
export const HEALTH_FACTOR_ALERT_THRESHOLD = new BigNumber(1.05);
export const HEALTH_FACTOR_LIQUIDATABLE = new BigNumber(1.0);
export const MAX_RETRIES = 3;
export const RETRY_DELAY_MS = 500;
