import {
  Connection,
  Keypair,
  PublicKey,
  TransactionInstruction,
  AccountMeta,
  SYSVAR_INSTRUCTIONS_PUBKEY,
} from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import BigNumber from "bignumber.js";
import { createHash } from "crypto";
import { LiquidationOpportunity, BotConfig, Protocol } from "../types";
import { PROTOCOL_CONFIGS, TOKEN_MINTS } from "../config/constants";
import { getConnection, getWallet } from "../utils/rpc";
import { createModuleLogger } from "../utils/logger";

const log = createModuleLogger("KAMINO_LIQ");

const PROGRAM_ID = PROTOCOL_CONFIGS[Protocol.KAMINO].programId;
const MAIN_MARKET = new PublicKey(
  "7u3HeHxYDLhnCoErrtycNokbQYbWGzLs6JSDqGAv5PfF"
);

const IX_LIQUIDATE = createHash("sha256")
  .update("global:liquidate_obligation_and_redeem_reserve_collateral")
  .digest()
  .subarray(0, 8);

const RESERVE_DISCRIMINATOR = Buffer.from([
  43, 242, 204, 202, 26, 247, 59, 127,
]);

const [LENDING_MARKET_AUTHORITY] = PublicKey.findProgramAddressSync(
  [Buffer.from("lma"), MAIN_MARKET.toBuffer()],
  PROGRAM_ID
);

// ─── Reserve binary layout offsets ───
//
// Derived from @kamino-finance/klend-sdk v5.1.11 borsh codegen:
//   Header: disc(8) + version(8) + lastUpdate(16) + lendingMarket(32) + farmColl(32) + farmDebt(32) = 128
//   ReserveLiquidity: 1232 bytes (mint/supply_vault/feeVault/amounts/bsf/padding)
//   reserveLiquidityPadding: 150 * u64 = 1200 bytes
//   → ReserveCollateral starts at 128 + 1232 + 1200 = 2560
//
const RES = {
  LIQUIDITY_MINT: 128,
  LIQUIDITY_SUPPLY_VAULT: 160,
  LIQUIDITY_FEE_VAULT: 192,
  LIQUIDITY_MINT_DECIMALS: 272,
  LIQUIDITY_TOKEN_PROGRAM: 408,
  COLLATERAL_MINT: 2560,
  COLLATERAL_SUPPLY_VAULT: 2600,
  MIN_DATA_LEN: 2632,
} as const;

const BATCH_SIZE = 100;

const JUPITER_QUOTE_URL = "https://quote-api.jup.ag/v6/quote";
const JUPITER_SWAP_IX_URL = "https://quote-api.jup.ag/v6/swap-instructions";
const DEFAULT_SLIPPAGE_BPS = 50;

// ─── Types ───

export interface KaminoReserveMeta {
  address: PublicKey;
  liquidityMint: PublicKey;
  liquiditySupplyVault: PublicKey;
  liquidityFeeVault: PublicKey;
  liquidityTokenProgram: PublicKey;
  liquidityMintDecimals: number;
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

export class KaminoLiquidator {
  private connection: Connection;
  private wallet: Keypair;
  private config: BotConfig;

  private mintToReserve = new Map<string, KaminoReserveMeta>();
  private addressToReserve = new Map<string, KaminoReserveMeta>();

  constructor(config: BotConfig) {
    this.config = config;
    this.connection = getConnection(config);
    this.wallet = getWallet(config);
  }

  async initialize(): Promise<void> {
    log.info(
      `Loading Kamino reserves for market ${MAIN_MARKET.toBase58().slice(0, 8)}...`
    );
    log.info(
      `Market authority PDA: ${LENDING_MARKET_AUTHORITY.toBase58().slice(0, 8)}...`
    );

    const stubs = await this.connection.getProgramAccounts(PROGRAM_ID, {
      filters: [
        {
          memcmp: {
            offset: 0,
            bytes: RESERVE_DISCRIMINATOR.toString("base64"),
            encoding: "base64",
          },
        },
        {
          memcmp: {
            offset: 32,
            bytes: MAIN_MARKET.toBase58(),
          },
        },
      ],
      dataSlice: { offset: 0, length: 0 },
    });

    log.info(`Found ${stubs.length} reserve accounts — loading data...`);

    const reservePks = stubs.map((s) => s.pubkey);
    for (let i = 0; i < reservePks.length; i += BATCH_SIZE) {
      const batch = reservePks.slice(i, i + BATCH_SIZE);
      let infos;
      try {
        infos = await this.connection.getMultipleAccountsInfo(batch);
      } catch (err) {
        log.warn(`Reserve batch fetch failed at offset ${i}: ${err}`);
        continue;
      }

      for (let j = 0; j < batch.length; j++) {
        const info = infos[j];
        if (!info || info.data.length < RES.MIN_DATA_LEN) continue;
        try {
          const meta = this.parseReserve(batch[j], info.data);
          if (meta) {
            this.mintToReserve.set(meta.liquidityMint.toBase58(), meta);
            this.addressToReserve.set(meta.address.toBase58(), meta);
          }
        } catch {
          // skip malformed reserve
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
      `Building Kamino liquidation: repay ${debtToRepay.symbol} → receive ${collateralToReceive.symbol} | ` +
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

    const repayLiqTokenProg = this.resolveTokenProgram(
      repayReserve.liquidityTokenProgram
    );
    const withdrawLiqTokenProg = this.resolveTokenProgram(
      withdrawReserve.liquidityTokenProgram
    );

    const data = Buffer.alloc(32);
    IX_LIQUIDATE.copy(data, 0);
    data.writeBigUInt64LE(liquidityAmount, 8);
    data.writeBigUInt64LE(BigInt(0), 16);
    data.writeBigUInt64LE(BigInt("18446744073709551615"), 24);

    const keys: AccountMeta[] = [
      {
        pubkey: this.wallet.publicKey,
        isSigner: true,
        isWritable: true,
      },
      {
        pubkey: position.accountAddress,
        isSigner: false,
        isWritable: true,
      },
      { pubkey: MAIN_MARKET, isSigner: false, isWritable: false },
      {
        pubkey: LENDING_MARKET_AUTHORITY,
        isSigner: false,
        isWritable: false,
      },
      { pubkey: repayReserve.address, isSigner: false, isWritable: true },
      {
        pubkey: repayReserve.liquidityMint,
        isSigner: false,
        isWritable: false,
      },
      {
        pubkey: repayReserve.liquiditySupplyVault,
        isSigner: false,
        isWritable: true,
      },
      {
        pubkey: withdrawReserve.address,
        isSigner: false,
        isWritable: true,
      },
      {
        pubkey: withdrawReserve.liquidityMint,
        isSigner: false,
        isWritable: false,
      },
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
        pubkey: withdrawReserve.liquidityFeeVault,
        isSigner: false,
        isWritable: true,
      },
      { pubkey: userSourceLiquidity, isSigner: false, isWritable: true },
      {
        pubkey: userDestinationCollateral,
        isSigner: false,
        isWritable: true,
      },
      {
        pubkey: userDestinationLiquidity,
        isSigner: false,
        isWritable: true,
      },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: repayLiqTokenProg, isSigner: false, isWritable: false },
      { pubkey: withdrawLiqTokenProg, isSigner: false, isWritable: false },
      {
        pubkey: SYSVAR_INSTRUCTIONS_PUBKEY,
        isSigner: false,
        isWritable: false,
      },
    ];

    const liquidateIx = new TransactionInstruction({
      programId: PROGRAM_ID,
      keys,
      data,
    });

    log.info(
      `Kamino liquidation IX built: 20 accounts, ${rawAmount.toFixed(0)} raw debt`
    );

    const instructions: TransactionInstruction[] = [liquidateIx];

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
  // Reserve parsing & resolution
  // ──────────────────────────────────────────────

  resolveReserveForMint(mint: PublicKey): KaminoReserveMeta | null {
    return this.mintToReserve.get(mint.toBase58()) ?? null;
  }

  resolveReserveByAddress(address: PublicKey): KaminoReserveMeta | null {
    return this.addressToReserve.get(address.toBase58()) ?? null;
  }

  private parseReserve(
    pubkey: PublicKey,
    data: Buffer
  ): KaminoReserveMeta | null {
    const liquidityMint = new PublicKey(
      data.subarray(RES.LIQUIDITY_MINT, RES.LIQUIDITY_MINT + 32)
    );
    if (liquidityMint.equals(PublicKey.default)) return null;

    const liquiditySupplyVault = new PublicKey(
      data.subarray(
        RES.LIQUIDITY_SUPPLY_VAULT,
        RES.LIQUIDITY_SUPPLY_VAULT + 32
      )
    );
    const liquidityFeeVault = new PublicKey(
      data.subarray(RES.LIQUIDITY_FEE_VAULT, RES.LIQUIDITY_FEE_VAULT + 32)
    );
    const liquidityMintDecimals = Number(
      data.readBigUInt64LE(RES.LIQUIDITY_MINT_DECIMALS)
    );
    const liquidityTokenProgram = new PublicKey(
      data.subarray(
        RES.LIQUIDITY_TOKEN_PROGRAM,
        RES.LIQUIDITY_TOKEN_PROGRAM + 32
      )
    );
    const collateralMint = new PublicKey(
      data.subarray(RES.COLLATERAL_MINT, RES.COLLATERAL_MINT + 32)
    );
    const collateralSupplyVault = new PublicKey(
      data.subarray(
        RES.COLLATERAL_SUPPLY_VAULT,
        RES.COLLATERAL_SUPPLY_VAULT + 32
      )
    );

    if (
      collateralMint.equals(PublicKey.default) ||
      collateralSupplyVault.equals(PublicKey.default)
    ) {
      log.debug(
        `Skipping reserve ${pubkey.toBase58().slice(0, 8)}: empty collateral fields`
      );
      return null;
    }

    return {
      address: pubkey,
      liquidityMint,
      liquiditySupplyVault,
      liquidityFeeVault,
      liquidityTokenProgram,
      liquidityMintDecimals,
      collateralMint,
      collateralSupplyVault,
    };
  }

  private resolveTokenProgram(stored: PublicKey): PublicKey {
    if (stored.equals(PublicKey.default)) return TOKEN_PROGRAM_ID;
    return stored;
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
        instructions.push(KaminoLiquidator.deserializeJupiterIx(ix));
      }
    }
    if (swapData.swapInstruction) {
      instructions.push(
        KaminoLiquidator.deserializeJupiterIx(swapData.swapInstruction)
      );
    }
    if (swapData.cleanupInstruction) {
      instructions.push(
        KaminoLiquidator.deserializeJupiterIx(swapData.cleanupInstruction)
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
