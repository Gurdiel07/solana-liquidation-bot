/**
 * Creates an Address Lookup Table (ALT) containing the most commonly used
 * accounts for flash loan liquidations across MarginFi, Kamino, and Solend.
 *
 * An ALT compresses account addresses from 32 bytes to 1 byte each,
 * allowing complex multi-IX transactions to fit within the 1232-byte limit.
 *
 * Usage: npm run create-alt
 */

// Force live mode so the real wallet is loaded from env
process.env.BOT_MODE = "live";

import {
  PublicKey,
  SystemProgram,
  AddressLookupTableProgram,
  Transaction,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  ComputeBudgetProgram,
} from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { loadConfig } from "../config";
import { getConnection, getWallet } from "../utils/rpc";
import { PROTOCOL_CONFIGS, TOKEN_MINTS } from "../config/constants";
import { Protocol } from "../types";
import { MarginFiLiquidator } from "../executor/marginfi-liquidator";
import { KaminoLiquidator } from "../executor/kamino-liquidator";

const KAMINO_PROGRAM_ID = PROTOCOL_CONFIGS[Protocol.KAMINO].programId;
const KAMINO_MAIN_MARKET = new PublicKey(
  "7u3HeHxYDLhnCoErrtycNokbQYbWGzLs6JSDqGAv5PfF"
);
const SOLEND_PROGRAM_ID = PROTOCOL_CONFIGS[Protocol.SOLEND].programId;
const SOLEND_MAIN_MARKET = new PublicKey(
  "4UpD2fh7xH3VP9QQaXtsS1YY3bxzWhtfpks7FatyKvdY"
);

async function main() {
  console.log("╔═══════════════════════════════════════════╗");
  console.log("║   CREATE ADDRESS LOOKUP TABLE (ALT)       ║");
  console.log("╚═══════════════════════════════════════════╝\n");

  const config = loadConfig();
  const connection = getConnection(config);
  const wallet = getWallet(config);
  console.log(`Wallet: ${wallet.publicKey.toBase58()}`);

  const slot = await connection.getSlot();
  console.log(`RPC connected (slot ${slot})\n`);

  const accounts: PublicKey[] = [];

  // ─── MarginFi accounts ───

  console.log("Loading MarginFi accounts...");
  const mfLiq = new MarginFiLiquidator(config);
  await mfLiq.initialize();

  accounts.push(PROTOCOL_CONFIGS[Protocol.MARGINFI].programId);
  accounts.push(mfLiq.group);

  if (config.liquidatorMarginfiAccount) {
    accounts.push(new PublicKey(config.liquidatorMarginfiAccount));
  }

  accounts.push(TOKEN_PROGRAM_ID);
  accounts.push(ASSOCIATED_TOKEN_PROGRAM_ID);
  accounts.push(SystemProgram.programId);
  accounts.push(SYSVAR_INSTRUCTIONS_PUBKEY);

  // MarginFi USDC bank
  const usdcBank = await mfLiq.resolveBankForMint(TOKEN_MINTS.USDC);
  if (usdcBank) {
    console.log(`  USDC bank: ${usdcBank.address.toBase58().slice(0, 12)}...`);
    accounts.push(usdcBank.address, usdcBank.oracleKey, usdcBank.liquidityVault);
  }

  // MarginFi USDT bank
  const usdtBank = await mfLiq.resolveBankForMint(TOKEN_MINTS.USDT);
  if (usdtBank) {
    console.log(`  USDT bank: ${usdtBank.address.toBase58().slice(0, 12)}...`);
    accounts.push(usdtBank.address, usdtBank.oracleKey, usdtBank.liquidityVault);
  }

  // ─── Kamino accounts ───

  console.log("Loading Kamino accounts...");
  const kaminoLiq = new KaminoLiquidator(config);
  await kaminoLiq.initialize();

  accounts.push(KAMINO_PROGRAM_ID);
  accounts.push(KAMINO_MAIN_MARKET);

  const [kaminoLendingMarketAuthority] = PublicKey.findProgramAddressSync(
    [Buffer.from("lma"), KAMINO_MAIN_MARKET.toBuffer()],
    KAMINO_PROGRAM_ID
  );
  accounts.push(kaminoLendingMarketAuthority);

  for (const mint of [TOKEN_MINTS.USDC, TOKEN_MINTS.USDT, TOKEN_MINTS.SOL]) {
    const reserve = kaminoLiq.resolveReserveForMint(mint);
    if (reserve) {
      console.log(
        `  Kamino reserve (${mint.toBase58().slice(0, 8)}...): ${reserve.address.toBase58().slice(0, 12)}...`
      );
      accounts.push(
        reserve.address,
        reserve.liquidityMint,
        reserve.liquiditySupplyVault,
        reserve.liquidityFeeVault,
        reserve.collateralMint,
        reserve.collateralSupplyVault
      );
    }
  }

  // ─── Solend accounts ───

  console.log("Loading Solend accounts...");
  accounts.push(SOLEND_PROGRAM_ID);
  accounts.push(SOLEND_MAIN_MARKET);

  const [solendLendingMarketAuthority] = PublicKey.findProgramAddressSync(
    [SOLEND_MAIN_MARKET.toBuffer()],
    SOLEND_PROGRAM_ID
  );
  accounts.push(solendLendingMarketAuthority);

  // ─── Wallet ATAs ───

  console.log("Adding wallet ATAs...");
  for (const mint of [TOKEN_MINTS.USDC, TOKEN_MINTS.USDT]) {
    const ata = getAssociatedTokenAddressSync(mint, wallet.publicKey);
    accounts.push(ata);
  }

  // ─── Deduplicate & filter out zero addresses ───

  const seen = new Set<string>();
  const deduped: PublicKey[] = [];
  for (const pk of accounts) {
    const key = pk.toBase58();
    if (seen.has(key)) continue;
    if (pk.equals(PublicKey.default)) continue;
    seen.add(key);
    deduped.push(pk);
  }

  console.log(
    `\nCollected ${accounts.length} accounts → ${deduped.length} unique (after dedup + filter)\n`
  );

  // ─── Create the ALT ───

  async function sendAndConfirm(tx: Transaction): Promise<string> {
    tx.sign(wallet);
    const raw = tx.serialize();
    const sig = await connection.sendRawTransaction(raw, { skipPreflight: false, maxRetries: 3 });
    // Poll for confirmation instead of using WebSocket
    for (let attempt = 0; attempt < 30; attempt++) {
      await new Promise((r) => setTimeout(r, 2000));
      const status = await connection.getSignatureStatus(sig);
      if (status.value?.confirmationStatus === "confirmed" || status.value?.confirmationStatus === "finalized") {
        return sig;
      }
      if (status.value?.err) throw new Error(`TX failed: ${JSON.stringify(status.value.err)}`);
    }
    throw new Error(`TX confirmation timeout: ${sig}`);
  }

  console.log("Creating Address Lookup Table...");
  const recentSlot = await connection.getSlot("finalized");
  const [createIx, altAddress] = AddressLookupTableProgram.createLookupTable({
    authority: wallet.publicKey,
    payer: wallet.publicKey,
    recentSlot,
  });

  const createTx = new Transaction().add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: 100_000 }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 50_000 }),
    createIx
  );
  const { blockhash } = await connection.getLatestBlockhash("confirmed");
  createTx.recentBlockhash = blockhash;
  createTx.feePayer = wallet.publicKey;

  const createSig = await sendAndConfirm(createTx);
  console.log(`ALT created: ${altAddress.toBase58()}`);
  console.log(`  TX: ${createSig}\n`);

  // ─── Extend ALT in batches of 20 ───

  console.log(
    `Extending ALT with ${deduped.length} addresses (batches of 20)...`
  );
  for (let i = 0; i < deduped.length; i += 20) {
    const batch = deduped.slice(i, i + 20);
    const extendIx = AddressLookupTableProgram.extendLookupTable({
      payer: wallet.publicKey,
      authority: wallet.publicKey,
      lookupTable: altAddress,
      addresses: batch,
    });

    const extendTx = new Transaction().add(
      ComputeBudgetProgram.setComputeUnitLimit({ units: 100_000 }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 50_000 }),
      extendIx
    );
    const { blockhash: bh } = await connection.getLatestBlockhash("confirmed");
    extendTx.recentBlockhash = bh;
    extendTx.feePayer = wallet.publicKey;

    const extendSig = await sendAndConfirm(extendTx);
    console.log(
      `  Batch ${Math.floor(i / 20) + 1}: ${batch.length} addresses → ${extendSig.slice(0, 16)}...`
    );
  }

  // ─── Summary ───

  console.log("\n╔═══════════════════════════════════════════╗");
  console.log("║          ALT CREATION COMPLETE            ║");
  console.log("╠═══════════════════════════════════════════╣");
  console.log(`║ ALT Address: ${altAddress.toBase58()}`);
  console.log(`║ Accounts:    ${deduped.length}`);
  console.log("╚═══════════════════════════════════════════╝");
  console.log(`\nAdd to your .env:`);
  console.log(`  CUSTOM_ALT_ADDRESS=${altAddress.toBase58()}`);
}

main().catch((err) => {
  console.error(`\nALT creation failed: ${err}`);
  process.exit(1);
});
