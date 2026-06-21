import { Connection, Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import { BotConfig } from "../types";
import { createModuleLogger } from "./logger";

const log = createModuleLogger("RPC");

let connection: Connection | null = null;
let wallet: Keypair | null = null;

type AsyncFn<T> = () => Promise<T>;

class RpcLimiter {
  private inFlight = 0;
  private queue: Array<() => void> = [];
  private nextAllowedAt = 0;
  private coolDownUntil = 0;
  private lastPenaltyAt = 0;
  private penaltyMs = 0;

  constructor(
    private maxConcurrent: number,
    private minDelayMs: number
  ) {}

  noteRateLimit(penaltyMs: number): void {
    const now = Date.now();
    this.lastPenaltyAt = now;
    this.penaltyMs = Math.max(this.penaltyMs, penaltyMs);
    this.coolDownUntil = Math.max(this.coolDownUntil, now + penaltyMs);
  }

  private decayPenalty(now: number): void {
    if (this.penaltyMs <= 0) return;
    const QUIET_MS = 12_000;
    if (now - this.lastPenaltyAt < QUIET_MS) return;
    this.penaltyMs = Math.max(0, Math.floor(this.penaltyMs * 0.6));
  }

  private async acquire(): Promise<void> {
    if (this.inFlight < this.maxConcurrent) {
      this.inFlight++;
      return;
    }
    await new Promise<void>((resolve) => this.queue.push(resolve));
    this.inFlight++;
  }

  private release(): void {
    this.inFlight = Math.max(0, this.inFlight - 1);
    const next = this.queue.shift();
    if (next) next();
  }

  async run<T>(fn: AsyncFn<T>): Promise<T> {
    await this.acquire();
    try {
      const now = Date.now();
      this.decayPenalty(now);
      const effectiveMinDelay = this.minDelayMs + this.penaltyMs;
      const gateAt = Math.max(this.nextAllowedAt, this.coolDownUntil);
      if (effectiveMinDelay > 0 && now < gateAt) {
        await new Promise((r) => setTimeout(r, gateAt - now));
      }
      const res = await fn();
      if (effectiveMinDelay > 0) this.nextAllowedAt = Date.now() + effectiveMinDelay;
      return res;
    } finally {
      this.release();
    }
  }
}

function isRateLimitError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    msg.includes("429") ||
    msg.includes("Too Many Requests") ||
    msg.includes("rate limit") ||
    msg.includes("Rate limit")
  );
}

async function with429Backoff<T>(
  fn: AsyncFn<T>,
  opts?: {
    maxRetries?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    onRateLimit?: (delayMs: number) => void;
  }
): Promise<T> {
  const maxRetries = opts?.maxRetries ?? 6;
  const baseDelayMs = opts?.baseDelayMs ?? 250;
  const maxDelayMs = opts?.maxDelayMs ?? 10_000;

  let attempt = 0;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    try {
      return await fn();
    } catch (err) {
      if (!isRateLimitError(err) || attempt >= maxRetries) throw err;
      const jitter = Math.floor(Math.random() * 150);
      const delay = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt) + jitter);
      attempt++;
      opts?.onRateLimit?.(delay);
      log.warn(`[429] RPC rate limited — retrying in ${delay}ms (attempt ${attempt}/${maxRetries})`);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}

function wrapConnection(raw: Connection): Connection {
  // Safer defaults to reduce 429s on typical public/paid-tier RPCs.
  const maxConcurrent = parseInt(process.env.RPC_MAX_CONCURRENT || "4", 10);
  const minDelayMs = parseInt(process.env.RPC_MIN_DELAY_MS || "50", 10);
  const limiter = new RpcLimiter(
    Number.isFinite(maxConcurrent) && maxConcurrent > 0 ? maxConcurrent : 4,
    Number.isFinite(minDelayMs) && minDelayMs >= 0 ? minDelayMs : 50
  );

  const adaptive429 = (process.env.RPC_ADAPTIVE_429 ?? "true") !== "false";
  const wrap = <T>(fn: AsyncFn<T>) =>
    limiter.run(() =>
      with429Backoff(fn, {
        onRateLimit: adaptive429 ? (d) => limiter.noteRateLimit(d) : undefined,
      })
    );

  // Patch the heavy hitters (most 429s come from these).
  const conn: any = raw;
  const orig = {
    getProgramAccounts: raw.getProgramAccounts.bind(raw),
    getMultipleAccountsInfo: raw.getMultipleAccountsInfo.bind(raw),
    getAccountInfo: raw.getAccountInfo.bind(raw),
    getAddressLookupTable: raw.getAddressLookupTable.bind(raw),
    getLatestBlockhash: raw.getLatestBlockhash.bind(raw),
    getRecentPrioritizationFees: raw.getRecentPrioritizationFees.bind(raw),
    simulateTransaction: raw.simulateTransaction.bind(raw),
    sendRawTransaction: raw.sendRawTransaction.bind(raw),
    confirmTransaction: raw.confirmTransaction.bind(raw),
    getSlot: raw.getSlot.bind(raw),
    getBalance: raw.getBalance.bind(raw),
  };

  conn.getProgramAccounts = (...args: any[]) => wrap(() => (orig.getProgramAccounts as any)(...args));
  conn.getMultipleAccountsInfo = (...args: any[]) => wrap(() => (orig.getMultipleAccountsInfo as any)(...args));
  conn.getAccountInfo = (...args: any[]) => wrap(() => (orig.getAccountInfo as any)(...args));
  conn.getAddressLookupTable = (...args: any[]) => wrap(() => (orig.getAddressLookupTable as any)(...args));
  conn.getLatestBlockhash = (...args: any[]) => wrap(() => (orig.getLatestBlockhash as any)(...args));
  conn.getRecentPrioritizationFees = (...args: any[]) => wrap(() => (orig.getRecentPrioritizationFees as any)(...args));
  conn.simulateTransaction = (...args: any[]) => wrap(() => (orig.simulateTransaction as any)(...args));
  conn.sendRawTransaction = (...args: any[]) => wrap(() => (orig.sendRawTransaction as any)(...args));
  conn.confirmTransaction = (...args: any[]) => wrap(() => (orig.confirmTransaction as any)(...args));
  conn.getSlot = (...args: any[]) => wrap(() => (orig.getSlot as any)(...args));
  conn.getBalance = (...args: any[]) => wrap(() => (orig.getBalance as any)(...args));

  log.info(
    `RPC throttling enabled: RPC_MAX_CONCURRENT=${maxConcurrent}, RPC_MIN_DELAY_MS=${minDelayMs}, RPC_ADAPTIVE_429=${adaptive429}`
  );

  return raw;
}

export function getConnection(config: BotConfig): Connection {
  if (!connection) {
    const raw = new Connection(config.rpcUrl, {
      commitment: "confirmed",
      wsEndpoint: config.wsUrl,
    });
    connection = wrapConnection(raw);
    log.info(`Connected to ${config.useDevnet ? "devnet" : "mainnet"}: ${config.rpcUrl}`);
  }
  return connection;
}

export function getWallet(config: BotConfig): Keypair {
  if (!wallet) {
    if (config.walletPrivateKey) {
      try {
        const secretKey = bs58.decode(config.walletPrivateKey);
        wallet = Keypair.fromSecretKey(secretKey);
        log.info(`Wallet loaded: ${wallet.publicKey.toBase58().slice(0, 8)}...`);
      } catch {
        throw new Error("Invalid wallet private key. Must be base58 encoded.");
      }
    } else if (config.mode === "simulate" || config.mode === "dry-run") {
      wallet = Keypair.generate();
      log.info(
        `Temporary keypair for ${config.mode}: ${wallet.publicKey.toBase58().slice(0, 8)}...`
      );
    } else {
      throw new Error(
        "BOT_WALLET_PRIVATE_KEY required for live mode. Set it in .env."
      );
    }
  }
  return wallet;
}

export async function getSOLBalance(config: BotConfig): Promise<number> {
  const conn = getConnection(config);
  const w = getWallet(config);
  const balance = await conn.getBalance(w.publicKey);
  return balance / 1e9; // lamports to SOL
}

export async function checkRpcHealth(config: BotConfig): Promise<boolean> {
  try {
    const conn = getConnection(config);
    const slot = await conn.getSlot();
    log.info(`RPC healthy. Current slot: ${slot}`);
    return true;
  } catch (err) {
    log.error(`RPC health check failed: ${err}`);
    return false;
  }
}

let cachedPriorityFee = 50_000;
let lastPriorityFeeRefresh = 0;
const PRIORITY_FEE_TTL_MS = 15_000;

export async function getRecentPriorityFee(config: BotConfig): Promise<number> {
  if (Date.now() - lastPriorityFeeRefresh < PRIORITY_FEE_TTL_MS) {
    return cachedPriorityFee;
  }

  try {
    const res = await fetch(config.rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "priority-fee",
        method: "getPriorityFeeEstimate",
        params: [{ options: { priorityLevel: "High" } }],
      }),
    });

    if (res.ok) {
      const json = await res.json() as { result?: { priorityFeeEstimate?: number } };
      const estimate = json.result?.priorityFeeEstimate;
      if (estimate && estimate > 0) {
        cachedPriorityFee = Math.round(estimate);
        lastPriorityFeeRefresh = Date.now();
        log.debug(`Priority fee estimate: ${cachedPriorityFee} microLamports`);
        return cachedPriorityFee;
      }
    }
  } catch {
    // Helius-specific endpoint, fail silently on non-Helius RPCs
  }

  try {
    const conn = getConnection(config);
    const fees = await conn.getRecentPrioritizationFees();
    if (fees.length > 0) {
      const sorted = fees.map((f) => f.prioritizationFee).sort((a, b) => b - a);
      const p75 = sorted[Math.floor(sorted.length * 0.25)] || 50_000;
      cachedPriorityFee = Math.max(p75, 1_000);
      lastPriorityFeeRefresh = Date.now();
    }
  } catch {
    // fallback to cached value
  }

  return cachedPriorityFee;
}
