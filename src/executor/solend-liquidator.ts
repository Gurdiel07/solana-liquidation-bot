import {
  Connection,
  Keypair,
  PublicKey,
  TransactionInstruction,
  AccountMeta,
} from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import BigNumber from "bignumber.js";
import { LiquidationOpportunity, BotConfig, Protocol } from "../types";
import { PROTOCOL_CONFIGS, TOKEN_MINTS } from "../config/constants";
import { getConnection, getWallet } from "../utils/rpc";
import { createModuleLogger } from "../utils/logger";

const log = createModuleLogger("SOLEND_LIQ");

const PROGRAM_ID = PROTOCOL_CONFIGS[Protocol.SOLEND].programId;
const MAIN_MARKET = new PublicKey(
  "4UpD2fh7xH3VP9QQaXtsS1YY3bxzWhtfpks7FatyKvdY"
);

// SPL Token Lending instruction index 17 = LiquidateObligationAndRedeemReserveCollateral
const IX_TAG_LIQUIDATE_AND_REDEEM = 17;

const [LENDING_MARKET_AUTHORITY] = PublicKey.findProgramAddressSync(
  [MAIN_MARKET.toBuffer()],
  PROGRAM_ID
);

// ─── Solend reserve binary layout offsets (SPL Token Lending Pack + Switchboard) ───
//
// version(1) last_update(9) lending_market(32)
// liquidity: mint(32@42) decimals(1@74) supply_vault(32@75)
//            fee_receiver(32@107) pyth_oracle(32@139) switchboard_oracle(32@171)
//            available_amount(u64@203) borrowed_wads(u128@211) cum_rate_wads(u128@227) market_price(u128@243)
// collateral: mint(32@259) total_supply(u64@291) supply_vault(32@299)
//
const RES = {
  LENDING_MARKET: 10,
  LIQ_MINT: 42,
  LIQ_DECIMALS: 74,
  LIQ_SUPPLY_VAULT: 75,
  LIQ_FEE_RECEIVER: 107,
  COLL_MINT: 259,
  COLL_SUPPLY_VAULT: 299,
  MIN_DATA_LEN: 331,
} as const;

const BATCH_SIZE = 100;

const JUPITER_QUOTE_URL = "https://quote-api.jup.ag/v6/quote";
const JUPITER_SWAP_IX_URL = "https://quote-api.jup.ag/v6/swap-instructions";
const DEFAULT_SLIPPAGE_BPS = 50;

// ─── Types ───

export interface SolendReserveMeta {
  address: PublicKey;
  liquidityMint: PublicKey;
  liquidityMintDecimals: number;
  liquiditySupplyVault: PublicKey;
  liquidityFeeReceiver: PublicKey;
  collateralMint: PublicKey;
  collateralSupplyVault: PublicKey;
}

interface JupiterIxPayload {
  programId: string;
  accounts: { pubkey: string; isSigner: boolean; isWritable: boolean }[];
  data: string;
}

interface JupiterSwapIxResponse {
  setupInstructions?: JupiterIxPayload[];
  swapInstruction?: JupiterIxPayload;
  cleanupInstruction?: JupiterIxPayload;
}

// ─── Class ───

export class SolendLiquidator {
  private connection: Connection;
  private wallet: Keypair;
  private config: BotConfig;

  private mintToReserve = new Map<string, SolendReserveMeta>();
  private addressToReserve = new Map<string, SolendReserveMeta>();

  constructor(config: BotConfig) {
    this.config = config;
    this.connection = getConnection(config);
    this.wallet = getWallet(config);
  }

  async initialize(): Promise<void> {
    log.info(
      `Loading Solend reserves for market ${MAIN_MARKET.toBase58().slice(0, 8)}...`
    );
    log.info(
      `Market authority PDA: ${LENDING_MARKET_AUTHORITY.toBase58().slice(0, 8)}...`
    );

    const stubs = await this.connection.getProgramAccounts(PROGRAM_ID, {
      filters: [
        {
          memcmp: {
            offset: RES.LENDING_MARKET,
            bytes: MAIN_MARKET.toBase58(),
          },
        },
      ],
      dataSlice: { offset: 0, length: 0 },
    });

    // Solend reserves share the program with obligations; filter by data size.
    // Reserves are typically ~620+ bytes, obligations are 1300 bytes.
    // Fetch all stubs, then filter by parsability.
    log.info(`Found ${stubs.length} accounts with market filter — loading reserves...`);

    const allPks = stubs.map((s) => s.pubkey);
    for (let i = 0; i < allPks.length; i += BATCH_SIZE) {
      const batch = allPks.slice(i, i + BATCH_SIZE);
      let infos;
      try {
        infos = await this.connection.getMultipleAccountsInfo(batch);
      } catch (err) {
        log.warn(`Reserve batch fetch failed at offset ${i}: ${err}`);
        continue;
      }

      for (let j = 0; j < batch.length; j++) {
        const info = infos[j];
        if (!info) continue;
        // Skip obligations (1300 bytes) and too-small accounts
        if (info.data.length === 1300 || info.data.length < RES.MIN_DATA_LEN)
          continue;
        try {
          const meta = this.parseReserve(batch[j], info.data);
          if (meta) {
            this.mintToReserve.set(meta.liquidityMint.toBase58(), meta);
            this.addressToReserve.set(meta.address.toBase58(), meta);
          }
        } catch {
          // skip malformed
        }
      }
    }

    log.info(`Reserve cache ready — ${this.mintToReserve.size} reserves loaded`);
  }

  // ──────────────────────────────────────────────
  // Instruction builder
  // ──────────────────────────────────────────────

  async buildLiquidationInstructions(
    opportunity: LiquidationOpportunity
  ): Promise<TransactionInstruction[]> {
    const { position, debtToRepay, collateralToReceive } = opportunity;

    log.info(
      `Building Solend liquidation: repay ${debtToRepay.symbol} → receive ${collateralToReceive.symbol} | ` +
        `obligation=${position.accountAddress.toBase58().slice(0, 8)}...`
    );

    const repayReserve = this.resolveReserveForMint(debtToRepay.mint);
    const withdrawReserve = this.resolveReserveForMint(
      collateralToReceive.mint
    );

    if (!repayReserve) {
      throw new Error(
        `Repay reserve not found for mint ${debtToRepay.mint.toBase58().slice(0, 8)}... ` +
          `(${this.mintToReserve.size} reserves cached)`
      );
    }
    if (!withdrawReserve) {
      throw new Error(
        `Withdraw reserve not found for mint ${collateralToReceive.mint.toBase58().slice(0, 8)}... ` +
          `(${this.mintToReserve.size} reserves cached)`
      );
    }

    const decimals =
      debtToRepay.decimals || repayReserve.liquidityMintDecimals || 6;
    const rawAmount = debtToRepay.amount
      .times(new BigNumber(10).pow(decimals))
      .integerValue(BigNumber.ROUND_DOWN);
    if (rawAmount.lte(0)) {
      throw new Error(
        `Debt amount must be > 0 (raw=${rawAmount.toFixed(0)}, ` +
          `human=${debtToRepay.amount.toFixed(8)}, decimals=${decimals})`
      );
    }
    const liquidityAmount = BigInt(rawAmount.toFixed(0));

    log.info(
      `Repay: ${debtToRepay.amount.toFixed(6)} ${debtToRepay.symbol} → ${rawAmount.toFixed(0)} raw (${decimals} dec) | ` +
        `repayReserve=${repayReserve.address.toBase58().slice(0, 8)} | ` +
        `withdrawReserve=${withdrawReserve.address.toBase58().slice(0, 8)}`
    );

    // User token accounts (ATAs)
    const userSourceLiquidity = getAssociatedTokenAddressSync(
      repayReserve.liquidityMint,
      this.wallet.publicKey
    );
    const userDestinationCollateral = getAssociatedTokenAddressSync(
      withdrawReserve.collateralMint,
      this.wallet.publicKey
    );
    const userDestinationLiquidity = getAssociatedTokenAddressSync(
      withdrawReserve.liquidityMint,
      this.wallet.publicKey
    );

    // Instruction data: [1B tag=17][8B liquidity_amount u64 LE]
    const data = Buffer.alloc(9);
    data.writeUInt8(IX_TAG_LIQUIDATE_AND_REDEEM, 0);
    data.writeBigUInt64LE(liquidityAmount, 1);

    // 15 accounts matching the Solend SDK instruction definition (index 17)
    const keys: AccountMeta[] = [
      { pubkey: userSourceLiquidity, isSigner: false, isWritable: true },
      { pubkey: userDestinationCollateral, isSigner: false, isWritable: true },
      { pubkey: userDestinationLiquidity, isSigner: false, isWritable: true },
      { pubkey: repayReserve.address, isSigner: false, isWritable: true },
      {
        pubkey: repayReserve.liquiditySupplyVault,
        isSigner: false,
        isWritable: true,
      },
      { pubkey: withdrawReserve.address, isSigner: false, isWritable: true },
      {
        pubkey: withdrawReserve.collateralMint,
        isSigner: false,
        isWritable: true,
      },
      {
        pubkey: withdrawReserve.collateralSupplyVault,
        isSigner: false,
        isWritable: true,
      },
      {
        pubkey: withdrawReserve.liquiditySupplyVault,
        isSigner: false,
        isWritable: true,
      },
      {
        pubkey: withdrawReserve.liquidityFeeReceiver,
        isSigner: false,
        isWritable: true,
      },
      { pubkey: position.accountAddress, isSigner: false, isWritable: true },
      { pubkey: MAIN_MARKET, isSigner: false, isWritable: false },
      { pubkey: LENDING_MARKET_AUTHORITY, isSigner: false, isWritable: false },
      { pubkey: this.wallet.publicKey, isSigner: true, isWritable: false },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ];

    const liquidateIx = new TransactionInstruction({
      programId: PROGRAM_ID,
      keys,
      data,
    });

    log.info(
      `Solend liquidation IX built: 15 accounts, ${rawAmount.toFixed(0)} raw debt`
    );

    const instructions: TransactionInstruction[] = [liquidateIx];

    // Jupiter swap (collateral → USDC) if needed
    if (!collateralToReceive.mint.equals(TOKEN_MINTS.USDC)) {
      const colDecimals =
        collateralToReceive.decimals ||
        withdrawReserve.liquidityMintDecimals ||
        6;
      const colRaw = collateralToReceive.amount
        .times(new BigNumber(10).pow(colDecimals))
        .integerValue(BigNumber.ROUND_DOWN);

      try {
        const swapIxs = await this.buildJupiterSwapIxs(
          collateralToReceive.mint,
          TOKEN_MINTS.USDC,
          colRaw.toFixed(0),
          DEFAULT_SLIPPAGE_BPS
        );
        instructions.push(...swapIxs);
        log.info(
          `Jupiter swap attached: ${collateralToReceive.symbol} → USDC`
        );
      } catch (err) {
        log.warn(
          `Jupiter swap unavailable — returning liquidation-only IXs: ${err}`
        );
      }
    } else {
      log.info("Collateral is USDC — no swap needed");
    }

    log.info(`Instruction set ready: ${instructions.length} IXs`);
    return instructions;
  }

  // ──────────────────────────────────────────────
  // Reserve resolution
  // ──────────────────────────────────────────────

  resolveReserveForMint(mint: PublicKey): SolendReserveMeta | null {
    return this.mintToReserve.get(mint.toBase58()) ?? null;
  }

  resolveReserveByAddress(address: PublicKey): SolendReserveMeta | null {
    return this.addressToReserve.get(address.toBase58()) ?? null;
  }

  private parseReserve(
    pubkey: PublicKey,
    data: Buffer
  ): SolendReserveMeta | null {
    const liquidityMint = new PublicKey(
      data.subarray(RES.LIQ_MINT, RES.LIQ_MINT + 32)
    );
    if (liquidityMint.equals(PublicKey.default)) return null;

    const liquidityMintDecimals = data[RES.LIQ_DECIMALS];
    const liquiditySupplyVault = new PublicKey(
      data.subarray(RES.LIQ_SUPPLY_VAULT, RES.LIQ_SUPPLY_VAULT + 32)
    );
    const liquidityFeeReceiver = new PublicKey(
      data.subarray(RES.LIQ_FEE_RECEIVER, RES.LIQ_FEE_RECEIVER + 32)
    );
    const collateralMint = new PublicKey(
      data.subarray(RES.COLL_MINT, RES.COLL_MINT + 32)
    );
    const collateralSupplyVault = new PublicKey(
      data.subarray(RES.COLL_SUPPLY_VAULT, RES.COLL_SUPPLY_VAULT + 32)
    );

    if (
      collateralMint.equals(PublicKey.default) ||
      collateralSupplyVault.equals(PublicKey.default)
    ) {
      return null;
    }

    return {
      address: pubkey,
      liquidityMint,
      liquidityMintDecimals,
      liquiditySupplyVault,
      liquidityFeeReceiver,
      collateralMint,
      collateralSupplyVault,
    };
  }

  // ──────────────────────────────────────────────
  // Jupiter v6 swap
  // ──────────────────────────────────────────────

  private async buildJupiterSwapIxs(
    inputMint: PublicKey,
    outputMint: PublicKey,
    amountRaw: string,
    slippageBps: number
  ): Promise<TransactionInstruction[]> {
    const quoteParams = new URLSearchParams({
      inputMint: inputMint.toBase58(),
      outputMint: outputMint.toBase58(),
      amount: amountRaw,
      slippageBps: slippageBps.toString(),
      onlyDirectRoutes: "false",
    });

    const quoteRes = await fetch(`${JUPITER_QUOTE_URL}?${quoteParams}`);
    if (!quoteRes.ok) {
      throw new Error(
        `Jupiter quote failed: ${quoteRes.status} ${await quoteRes.text()}`
      );
    }
    const quoteData = await quoteRes.json();

    const swapRes = await fetch(JUPITER_SWAP_IX_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        quoteResponse: quoteData,
        userPublicKey: this.wallet.publicKey.toBase58(),
        wrapAndUnwrapSol: true,
        dynamicComputeUnitLimit: true,
      }),
    });

    if (!swapRes.ok) {
      throw new Error(
        `Jupiter swap-instructions failed: ${swapRes.status} ${await swapRes.text()}`
      );
    }
    const swapData = (await swapRes.json()) as JupiterSwapIxResponse;

    const instructions: TransactionInstruction[] = [];

    if (swapData.setupInstructions) {
      for (const ix of swapData.setupInstructions) {
        instructions.push(SolendLiquidator.deserializeJupiterIx(ix));
      }
    }
    if (swapData.swapInstruction) {
      instructions.push(
        SolendLiquidator.deserializeJupiterIx(swapData.swapInstruction)
      );
    }
    if (swapData.cleanupInstruction) {
      instructions.push(
        SolendLiquidator.deserializeJupiterIx(swapData.cleanupInstruction)
      );
    }

    return instructions;
  }

  private static deserializeJupiterIx(
    ix: JupiterIxPayload
  ): TransactionInstruction {
    return new TransactionInstruction({
      programId: new PublicKey(ix.programId),
      keys: ix.accounts.map((a) => ({
        pubkey: new PublicKey(a.pubkey),
        isSigner: a.isSigner,
        isWritable: a.isWritable,
      })),
      data: Buffer.from(ix.data, "base64"),
    });
  }

  get reserveCacheSize(): number {
    return this.mintToReserve.size;
  }
}
