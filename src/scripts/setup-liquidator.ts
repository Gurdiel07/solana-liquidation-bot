import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  SystemProgram,
  sendAndConfirmTransaction,
  ComputeBudgetProgram,
} from "@solana/web3.js";
import bs58 from "bs58";
import { createHash } from "crypto";
import dotenv from "dotenv";
import * as fs from "fs";
import * as path from "path";

dotenv.config();

// ─── MarginFi constants ───

const MARGINFI_PROGRAM_ID = new PublicKey(
  "MFv2hWf31Z9kbCa1snEPYctwafyhdvnV7FZnsebVacA"
);
const DEFAULT_MARGINFI_GROUP = new PublicKey(
  "4qp6Fx6tnZkY5Wropq9wUYgtFxXKwE6viZxFHg3rdAG8"
);

// MarginfiAccount is zero-copy: 8-byte discriminator + account data
// Size from marginfi-v2: size_of::<MarginfiAccount>() + 8 = 2504
const MARGINFI_ACCOUNT_SIZE = 2504;

const IX_INIT_ACCOUNT = createHash("sha256")
  .update("global:marginfi_account_initialize")
  .digest()
  .subarray(0, 8);

const ACCOUNT_DISCRIMINATOR = createHash("sha256")
  .update("account:MarginfiAccount")
  .digest()
  .subarray(0, 8);

// ─── Helpers ───

const ENV_PATH = path.resolve(process.cwd(), ".env");

function readEnvFile(): string {
  if (!fs.existsSync(ENV_PATH)) return "";
  return fs.readFileSync(ENV_PATH, "utf-8");
}

function setEnvVar(key: string, value: string): void {
  let content = readEnvFile();
  const regex = new RegExp(`^${key}=.*$`, "m");

  if (regex.test(content)) {
    content = content.replace(regex, `${key}=${value}`);
  } else {
    content = content.trimEnd() + `\n${key}=${value}\n`;
  }

  fs.writeFileSync(ENV_PATH, content);
}

function getConnection(): Connection {
  const rpcUrl =
    process.env.HELIUS_RPC_URL ||
    process.env.SOLANA_RPC_URL ||
    "https://api.mainnet-beta.solana.com";

  return new Connection(rpcUrl, { commitment: "confirmed" });
}

// ─── Step 1: Wallet ───

function loadOrCreateWallet(): Keypair {
  const existingKey = process.env.BOT_WALLET_PRIVATE_KEY;

  if (existingKey && existingKey.trim().length > 0) {
    console.log("✔ Found existing BOT_WALLET_PRIVATE_KEY in .env");
    try {
      const secretKey = bs58.decode(existingKey.trim());
      return Keypair.fromSecretKey(secretKey);
    } catch {
      console.error("✘ Existing private key is invalid base58. Generating new one...");
    }
  }

  console.log("Generating new Solana keypair...");
  const wallet = Keypair.generate();
  const encoded = bs58.encode(wallet.secretKey);
  setEnvVar("BOT_WALLET_PRIVATE_KEY", encoded);
  console.log("✔ New keypair saved to .env as BOT_WALLET_PRIVATE_KEY");

  return wallet;
}

// ─── Step 2: Check existing MarginFi accounts ───

async function findExistingMarginFiAccount(
  connection: Connection,
  owner: PublicKey
): Promise<PublicKey | null> {
  console.log("\nSearching for existing MarginFi account...");

  // MarginfiAccount layout: [8 disc][32 group][32 authority]
  // authority is at offset 40
  const accounts = await connection.getProgramAccounts(MARGINFI_PROGRAM_ID, {
    filters: [
      {
        memcmp: {
          offset: 0,
          bytes: ACCOUNT_DISCRIMINATOR.toString("base64"),
          encoding: "base64",
        },
      },
      {
        memcmp: {
          offset: 8,
          bytes: DEFAULT_MARGINFI_GROUP.toBase58(),
        },
      },
      {
        memcmp: {
          offset: 40,
          bytes: owner.toBase58(),
        },
      },
    ],
  });

  if (accounts.length > 0) {
    return accounts[0].pubkey;
  }
  return null;
}

// ─── Step 3: Create MarginFi account ───

/**
 * Build and send `marginfi_account_initialize`.
 *
 * Accounts:
 *   0  marginfi_group
 *   1  marginfi_account  (init, mut, signer)
 *   2  authority          (signer)
 *   3  fee_payer          (mut, signer)
 *   4  system_program
 */
async function createMarginFiAccount(
  connection: Connection,
  wallet: Keypair
): Promise<PublicKey> {
  const newAccount = Keypair.generate();

  const space = MARGINFI_ACCOUNT_SIZE;
  const rentExempt = await connection.getMinimumBalanceForRentExemption(space);

  console.log(
    `Creating MarginFi account (${space} bytes, rent: ${(rentExempt / 1e9).toFixed(6)} SOL)...`
  );

  // Allocate the account via SystemProgram first
  const createAccountIx = SystemProgram.createAccount({
    fromPubkey: wallet.publicKey,
    newAccountPubkey: newAccount.publicKey,
    lamports: rentExempt,
    space,
    programId: MARGINFI_PROGRAM_ID,
  });

  // Build the initialize instruction
  const initIx = {
    programId: MARGINFI_PROGRAM_ID,
    keys: [
      { pubkey: DEFAULT_MARGINFI_GROUP, isSigner: false, isWritable: false },
      { pubkey: newAccount.publicKey, isSigner: true, isWritable: true },
      { pubkey: wallet.publicKey, isSigner: true, isWritable: false },
      { pubkey: wallet.publicKey, isSigner: true, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: IX_INIT_ACCOUNT,
  };

  const tx = new Transaction();
  tx.add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: 100_000 }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 50_000 }),
    createAccountIx,
    initIx
  );

  const { blockhash } = await connection.getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash;
  tx.feePayer = wallet.publicKey;

  const signature = await sendAndConfirmTransaction(
    connection,
    tx,
    [wallet, newAccount],
    { commitment: "confirmed" }
  );

  console.log(`✔ Transaction confirmed: ${signature}`);
  return newAccount.publicKey;
}

// ─── Simulate-mode helpers ───

async function findAnyMarginFiAccount(
  connection: Connection
): Promise<PublicKey | null> {
  console.log("Searching for any MarginFi account on mainnet...");
  const accounts = await connection.getProgramAccounts(MARGINFI_PROGRAM_ID, {
    filters: [
      {
        memcmp: {
          offset: 0,
          bytes: ACCOUNT_DISCRIMINATOR.toString("base64"),
          encoding: "base64",
        },
      },
      {
        memcmp: {
          offset: 8,
          bytes: DEFAULT_MARGINFI_GROUP.toBase58(),
        },
      },
    ],
    dataSlice: { offset: 0, length: 1 },
  });

  if (accounts.length > 0) {
    console.log(`Found ${accounts.length} MarginFi accounts — picking first.`);
    return accounts[0].pubkey;
  }
  return null;
}

async function setupSimulateMode(connection: Connection): Promise<void> {
  console.log("\n── SIMULATE MODE ──");
  console.log("No real wallet or SOL required. Discovering a MarginFi account...\n");

  const existingSim = process.env.SIMULATE_LIQUIDATOR_ACCOUNT;
  if (existingSim && existingSim.trim().length > 0) {
    console.log(`✔ SIMULATE_LIQUIDATOR_ACCOUNT already set: ${existingSim.slice(0, 20)}...`);
    return;
  }

  const account = await findAnyMarginFiAccount(connection);
  if (account) {
    setEnvVar("SIMULATE_LIQUIDATOR_ACCOUNT", account.toBase58());
    console.log(`✔ SIMULATE_LIQUIDATOR_ACCOUNT saved: ${account.toBase58()}`);
  } else {
    console.log("⚠ No MarginFi accounts found. Simulation will auto-discover at runtime.");
  }

  console.log("\n╔═══════════════════════════════════════════╗");
  console.log("║         SIMULATE SETUP COMPLETE           ║");
  console.log("╚═══════════════════════════════════════════╝");
  console.log("\nNext steps:");
  console.log("  1. Run: BOT_MODE=simulate npm run dev");
  console.log("  2. Check logs for simulated liquidation results");
}

// ─── Main ───

async function main() {
  console.log("╔═══════════════════════════════════════════╗");
  console.log("║   LIQUIDATOR SETUP — Solana / MarginFi    ║");
  console.log("╚═══════════════════════════════════════════╝\n");

  const connection = getConnection();

  try {
    const slot = await connection.getSlot();
    console.log(`✔ RPC connected (slot ${slot})`);
  } catch (err) {
    console.error(`✘ RPC connection failed: ${err}`);
    process.exit(1);
  }

  const mode = (process.env.BOT_MODE ?? "dry-run").toLowerCase();

  if (mode === "simulate") {
    await setupSimulateMode(connection);
    return;
  }

  // Standard setup (dry-run / live) — requires a wallet
  const wallet = loadOrCreateWallet();
  const walletAddress = wallet.publicKey.toBase58();
  console.log(`\n📍 Wallet address: ${walletAddress}`);

  const balance = await connection.getBalance(wallet.publicKey);
  const solBalance = balance / 1e9;
  console.log(`💰 SOL balance: ${solBalance.toFixed(6)} SOL`);

  if (solBalance < 0.01) {
    console.log(
      `\n⚠ Balance too low. Send at least 0.1 SOL to:\n   ${walletAddress}\n`
    );
    console.log("Then re-run: npm run setup");
    process.exit(0);
  }

  // Step 3: MarginFi account
  const existingAccount = await findExistingMarginFiAccount(
    connection,
    wallet.publicKey
  );

  let marginfiAccountAddress: PublicKey;

  if (existingAccount) {
    console.log(
      `\n✔ Found existing MarginFi account: ${existingAccount.toBase58()}`
    );
    marginfiAccountAddress = existingAccount;
  } else {
    console.log("\nNo existing MarginFi account found. Creating one...");
    marginfiAccountAddress = await createMarginFiAccount(connection, wallet);
    console.log(
      `✔ MarginFi account created: ${marginfiAccountAddress.toBase58()}`
    );
  }

  setEnvVar("LIQUIDATOR_MARGINFI_ACCOUNT", marginfiAccountAddress.toBase58());
  console.log("✔ LIQUIDATOR_MARGINFI_ACCOUNT saved to .env");

  // Summary
  const finalBalance = await connection.getBalance(wallet.publicKey);
  console.log("\n╔═══════════════════════════════════════════╗");
  console.log("║              SETUP COMPLETE               ║");
  console.log("╠═══════════════════════════════════════════╣");
  console.log(`║ Wallet:    ${walletAddress.slice(0, 20)}...`);
  console.log(`║ MarginFi:  ${marginfiAccountAddress.toBase58().slice(0, 20)}...`);
  console.log(`║ SOL left:  ${(finalBalance / 1e9).toFixed(6)} SOL`);
  console.log("╚═══════════════════════════════════════════╝");
  console.log("\nNext steps:");
  console.log("  1. Set BOT_MODE=live in .env");
  console.log("  2. Run: npm run dev");
  console.log("  3. Monitor logs in bot.log and Telegram");
}

main().catch((err) => {
  console.error(`\n✘ Setup failed: ${err}`);
  process.exit(1);
});
