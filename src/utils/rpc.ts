import { Connection, Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import { BotConfig } from "../types";
import { createModuleLogger } from "./logger";

const log = createModuleLogger("RPC");

let connection: Connection | null = null;
let wallet: Keypair | null = null;

export function getConnection(config: BotConfig): Connection {
  if (!connection) {
    connection = new Connection(config.rpcUrl, {
      commitment: "confirmed",
      wsEndpoint: config.wsUrl,
    });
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
