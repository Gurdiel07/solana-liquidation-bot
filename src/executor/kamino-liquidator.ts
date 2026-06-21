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
  createAssociatedTokenAccountIdempotentInstruction,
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

const IX_LIQUIDATE_V2 = createHash("sha256")
  .update("global:liquidate_obligation_and_redeem_reserve_collateral_v2")
  .digest()
  .subarray(0, 8);

const IX_REFRESH_RESERVE = createHash("sha256")
  .update("global:refresh_reserve")
  .digest()
  .subarray(0, 8);

const IX_REFRESH_OBLIGATION = createHash("sha256")
  .update("global:refresh_obligation")
  .digest()
  .subarray(0, 8);

const RESERVE_DISCRIMINATOR = Buffer.from([
  43, 242, 204, 202, 26, 247, 59, 127,
]);

const FARMS_PROGRAM_ID = new PublicKey(
  "FarmsPZpWu9i7Kky8tPN37rs2TpmMrAZrC7S7vJa91Hr"
);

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
  FARM_COLLATERAL: 64,
  FARM_DEBT: 96,
  LIQUIDITY_MINT: 128,
  LIQUIDITY_SUPPLY_VAULT: 160,
  LIQUIDITY_FEE_VAULT: 192,
  LIQUIDITY_MINT_DECIMALS: 272,
  LIQUIDITY_TOKEN_PROGRAM: 408,
  COLLATERAL_MINT: 2560,
  COLLATERAL_SUPPLY_VAULT: 2600,
  // TokenInfo oracles (within ReserveConfig)
  // TokenInfo.name at 5032, +80 to scopeConfig.priceFeed, then +48 ScopeConfig, +64 SBConfig, +32 Pyth
  SCOPE_PRICE_FEED: 5112,
  SWITCHBOARD_PRICE: 5160,
  SWITCHBOARD_TWAP: 5192,
  PYTH_ORACLE: 5224,
  MIN_DATA_LEN: 5256,
} as const;

// Obligation layout offsets (from IDL: 8 disc + 8 tag + 16 lastUpdate + 32 market + 32 owner = 96)
const OBLIG = {
  DEPOSITS_START: 96,
  DEPOSIT_STRIDE: 136,   // ObligationCollateral size
  BORROWS_START: 1208,   // 96 + 8*136 + 8(ltv) + 16(deposited_value_sf)
  BORROW_STRIDE: 200,    // ObligationLiquidity size
} as const;

const BATCH_SIZE = 100;

const JUPITER_QUOTE_URL = "https://api.jup.ag/swap/v1/quote";
const JUPITER_SWAP_IX_URL = "https://api.jup.ag/swap/v1/swap-instructions";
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
  farmCollateral: PublicKey;
  farmDebt: PublicKey;
  scopePriceFeed: PublicKey;
  switchboardPrice: PublicKey;
  switchboardTwap: PublicKey;
  pythOracle: PublicKey;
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
  addressLookupTableAddresses?: string[];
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
    opportunity: LiquidationOpportunity,
    options?: { skipPreSwap?: boolean; skipAtaCreation?: boolean }
  ): Promise<{ instructions: TransactionInstruction[]; altAddresses: string[] }> {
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

    // V2: 8 disc + 8 liquidity_amount + 8 min_acceptable + 8 max_ltv_override = 32
    const data = Buffer.alloc(32);
    IX_LIQUIDATE_V2.copy(data, 0);
    data.writeBigUInt64LE(liquidityAmount, 8);
    data.writeBigUInt64LE(BigInt(0), 16);
    data.writeBigUInt64LE(BigInt(0), 24); // 0 = no LTV override (normal liquidation)

    // Derive farm accounts for V2
    const collFarmState = withdrawReserve.farmCollateral;
    const debtFarmState = repayReserve.farmDebt;

    const collFarmActive = !collFarmState.equals(PublicKey.default);
    const debtFarmActive = !debtFarmState.equals(PublicKey.default);

    const collObligFarmUser = collFarmActive
      ? PublicKey.findProgramAddressSync(
          [Buffer.from("user"), collFarmState.toBuffer(), position.accountAddress.toBuffer()],
          FARMS_PROGRAM_ID
        )[0]
      : PROGRAM_ID;

    const debtObligFarmUser = debtFarmActive
      ? PublicKey.findProgramAddressSync(
          [Buffer.from("user"), debtFarmState.toBuffer(), position.accountAddress.toBuffer()],
          FARMS_PROGRAM_ID
        )[0]
      : PROGRAM_ID;

    const keys: AccountMeta[] = [
      // -- liquidation_accounts (20) --
      { pubkey: this.wallet.publicKey, isSigner: true, isWritable: true },
      { pubkey: position.accountAddress, isSigner: false, isWritable: true },
      { pubkey: MAIN_MARKET, isSigner: false, isWritable: false },
      { pubkey: LENDING_MARKET_AUTHORITY, isSigner: false, isWritable: false },
      { pubkey: repayReserve.address, isSigner: false, isWritable: true },
      { pubkey: repayReserve.liquidityMint, isSigner: false, isWritable: false },
      { pubkey: repayReserve.liquiditySupplyVault, isSigner: false, isWritable: true },
      { pubkey: withdrawReserve.address, isSigner: false, isWritable: true },
      { pubkey: withdrawReserve.liquidityMint, isSigner: false, isWritable: false },
      { pubkey: withdrawReserve.collateralMint, isSigner: false, isWritable: true },
      { pubkey: withdrawReserve.collateralSupplyVault, isSigner: false, isWritable: true },
      { pubkey: withdrawReserve.liquiditySupplyVault, isSigner: false, isWritable: true },
      { pubkey: withdrawReserve.liquidityFeeVault, isSigner: false, isWritable: true },
      { pubkey: userSourceLiquidity, isSigner: false, isWritable: true },
      { pubkey: userDestinationCollateral, isSigner: false, isWritable: true },
      { pubkey: userDestinationLiquidity, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: repayLiqTokenProg, isSigner: false, isWritable: false },
      { pubkey: withdrawLiqTokenProg, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_INSTRUCTIONS_PUBKEY, isSigner: false, isWritable: false },
      // -- collateral_farms_accounts (2) --
      { pubkey: collObligFarmUser, isSigner: false, isWritable: true },
      { pubkey: collFarmActive ? collFarmState : PROGRAM_ID, isSigner: false, isWritable: true },
      // -- debt_farms_accounts (2) --
      { pubkey: debtObligFarmUser, isSigner: false, isWritable: true },
      { pubkey: debtFarmActive ? debtFarmState : PROGRAM_ID, isSigner: false, isWritable: true },
      // -- farms_program (1) --
      { pubkey: FARMS_PROGRAM_ID, isSigner: false, isWritable: false },
    ];

    // V2 requires all deposit reserves as remaining accounts for health calculation
    const depositReserveAddresses = new Set<string>();
    for (const col of position.collateral) {
      const res = this.resolveReserveForMint(col.mint);
      if (res) depositReserveAddresses.add(res.address.toBase58());
    }
    for (const addr of depositReserveAddresses) {
      keys.push({
        pubkey: new PublicKey(addr),
        isSigner: false,
        isWritable: false,
      });
    }

    const liquidateIx = new TransactionInstruction({
      programId: PROGRAM_ID,
      keys,
      data,
    });

    log.info(
      `Kamino V2 IX built: ${keys.length} accounts (${depositReserveAddresses.size} deposit reserves), ` +
        `${rawAmount.toFixed(0)} raw debt`
    );

    const ataInstructions: TransactionInstruction[] = [];
    if (!options?.skipAtaCreation) {
      ataInstructions.push(
        createAssociatedTokenAccountIdempotentInstruction(
          this.wallet.publicKey,
          userSourceLiquidity,
          this.wallet.publicKey,
          repayReserve.liquidityMint
        ),
        createAssociatedTokenAccountIdempotentInstruction(
          this.wallet.publicKey,
          userDestinationCollateral,
          this.wallet.publicKey,
          withdrawReserve.collateralMint
        ),
        createAssociatedTokenAccountIdempotentInstruction(
          this.wallet.publicKey,
          userDestinationLiquidity,
          this.wallet.publicKey,
          withdrawReserve.liquidityMint
        )
      );
    }

    let altAddresses: string[] = [];
    const preSwapIxs: TransactionInstruction[] = [];

    if (!options?.skipPreSwap) {
      const WSOL = new PublicKey("So11111111111111111111111111111111111111112");
      if (!debtToRepay.mint.equals(WSOL)) {
        try {
          const swapResult = await this.buildJupiterSwapIxs(
            WSOL,
            debtToRepay.mint,
            rawAmount.toFixed(0),
            DEFAULT_SLIPPAGE_BPS,
            "ExactOut"
          );
          preSwapIxs.push(...swapResult.instructions);
          altAddresses = swapResult.altAddresses;
          log.info(
            `Pre-swap: SOL → ${debtToRepay.symbol} (ExactOut ${rawAmount.toFixed(0)} raw, ${altAddresses.length} ALTs)`
          );
        } catch (err) {
          log.warn(`Jupiter pre-swap unavailable — liquidation will likely fail: ${err}`);
        }
      } else {
        log.info("Debt is SOL — no pre-swap needed");
      }
    }

    // Order: ATAs → pre-swap (SOL→debt) → liquidation
    const instructions: TransactionInstruction[] = [
      ...ataInstructions,
      ...preSwapIxs,
      liquidateIx,
    ];

    log.info(`Instruction set ready: ${instructions.length} IXs`);
    return { instructions, altAddresses };
  }

  /**
   * Build refresh_reserve IXs for reserves involved in a liquidation.
   * Kamino requires reserves to be refreshed in the same slot as the liquidation.
   */
  buildRefreshReserveIxs(opportunity: LiquidationOpportunity): TransactionInstruction[] {
    const { debtToRepay, collateralToReceive } = opportunity;
    const repayReserve = this.resolveReserveForMint(debtToRepay.mint);
    const withdrawReserve = this.resolveReserveForMint(collateralToReceive.mint);
    if (!repayReserve || !withdrawReserve) return [];

    const reserves = new Map<string, KaminoReserveMeta>();
    reserves.set(repayReserve.address.toBase58(), repayReserve);
    reserves.set(withdrawReserve.address.toBase58(), withdrawReserve);

    const ixs: TransactionInstruction[] = [];
    for (const [, meta] of reserves) {
      const pyth = meta.pythOracle.equals(PublicKey.default) ? PROGRAM_ID : meta.pythOracle;
      const sbPrice = meta.switchboardPrice.equals(PublicKey.default) ? PROGRAM_ID : meta.switchboardPrice;
      const sbTwap = meta.switchboardTwap.equals(PublicKey.default) ? PROGRAM_ID : meta.switchboardTwap;
      const scope = meta.scopePriceFeed.equals(PublicKey.default) ? PROGRAM_ID : meta.scopePriceFeed;

      ixs.push(new TransactionInstruction({
        programId: PROGRAM_ID,
        data: IX_REFRESH_RESERVE,
        keys: [
          { pubkey: meta.address, isSigner: false, isWritable: true },
          { pubkey: MAIN_MARKET, isSigner: false, isWritable: false },
          { pubkey: pyth, isSigner: false, isWritable: false },
          { pubkey: sbPrice, isSigner: false, isWritable: false },
          { pubkey: sbTwap, isSigner: false, isWritable: false },
          { pubkey: scope, isSigner: false, isWritable: false },
        ],
      }));
    }

    log.info(`[REFRESH] ${ixs.length} refresh_reserve IXs for liquidation`);
    return ixs;
  }

  async buildRefreshObligationIx(opportunity: LiquidationOpportunity): Promise<TransactionInstruction> {
    const { position } = opportunity;

    const reserveAddresses = new Set<string>();

    // Read on-chain obligation data to get ALL deposit/borrow reserves
    const obligInfo = await this.connection.getAccountInfo(position.accountAddress);
    if (obligInfo && obligInfo.data.length > 1208) {
      const d = obligInfo.data;
      // 8 deposit slots: depositReserve at offset 96 + i*136
      for (let i = 0; i < 8; i++) {
        const off = 96 + i * OBLIG.DEPOSIT_STRIDE;
        const pk = new PublicKey(d.subarray(off, off + 32));
        if (!pk.equals(PublicKey.default)) reserveAddresses.add(pk.toBase58());
      }
      // 5 borrow slots: borrowReserve at offset 1208 + i*200
      for (let i = 0; i < 5; i++) {
        const off = OBLIG.BORROWS_START + i * OBLIG.BORROW_STRIDE;
        const pk = new PublicKey(d.subarray(off, off + 32));
        if (!pk.equals(PublicKey.default)) reserveAddresses.add(pk.toBase58());
      }
    } else {
      // Fallback to position data
      for (const col of position.collateral) {
        const res = this.resolveReserveForMint(col.mint);
        if (res) reserveAddresses.add(res.address.toBase58());
      }
      for (const debt of position.debt) {
        const res = this.resolveReserveForMint(debt.mint);
        if (res) reserveAddresses.add(res.address.toBase58());
      }
    }

    const keys: AccountMeta[] = [
      { pubkey: MAIN_MARKET, isSigner: false, isWritable: false },
      { pubkey: position.accountAddress, isSigner: false, isWritable: true },
    ];
    for (const addr of reserveAddresses) {
      keys.push({ pubkey: new PublicKey(addr), isSigner: false, isWritable: false });
    }

    log.info(`[REFRESH] refresh_obligation IX: ${reserveAddresses.size} reserves`);
    return new TransactionInstruction({
      programId: PROGRAM_ID,
      data: IX_REFRESH_OBLIGATION,
      keys,
    });
  }

  /**
   * Build only ATAs + liquidation IX, without any Jupiter swap.
   * Used by cross-protocol flash loan wrapping.
   * Includes refresh_reserve + refresh_obligation IXs.
   */
  async buildRawLiquidationIxs(
    opportunity: LiquidationOpportunity,
    options?: { skipAtaCreation?: boolean }
  ): Promise<TransactionInstruction[]> {
    const refreshReserveIxs = this.buildRefreshReserveIxs(opportunity);
    const refreshObligationIx = await this.buildRefreshObligationIx(opportunity);
    const result = await this.buildLiquidationInstructions(opportunity, {
      skipPreSwap: true,
      skipAtaCreation: options?.skipAtaCreation,
    });
    return [...refreshReserveIxs, refreshObligationIx, ...result.instructions];
  }

  /**
   * Returns the PublicKeys of ATAs needed for this liquidation so the
   * executor can create them in a separate preliminary transaction.
   */
  getRequiredAtas(opportunity: LiquidationOpportunity): {
    mints: PublicKey[];
    atas: { mint: PublicKey; ata: PublicKey }[];
  } {
    const { debtToRepay, collateralToReceive } = opportunity;
    const repayReserve = this.resolveReserveForMint(debtToRepay.mint);
    const withdrawReserve = this.resolveReserveForMint(collateralToReceive.mint);
    if (!repayReserve || !withdrawReserve) return { mints: [], atas: [] };

    const mints = [
      repayReserve.liquidityMint,
      withdrawReserve.collateralMint,
      withdrawReserve.liquidityMint,
    ];
    const uniqueMints = [...new Map(mints.map((m) => [m.toBase58(), m])).values()];
    return {
      mints: uniqueMints,
      atas: uniqueMints.map((mint) => ({
        mint,
        ata: getAssociatedTokenAddressSync(mint, this.wallet.publicKey),
      })),
    };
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

    const farmCollateral = new PublicKey(
      data.subarray(RES.FARM_COLLATERAL, RES.FARM_COLLATERAL + 32)
    );
    const farmDebt = new PublicKey(
      data.subarray(RES.FARM_DEBT, RES.FARM_DEBT + 32)
    );

    const scopePriceFeed = new PublicKey(
      data.subarray(RES.SCOPE_PRICE_FEED, RES.SCOPE_PRICE_FEED + 32)
    );
    const switchboardPrice = new PublicKey(
      data.subarray(RES.SWITCHBOARD_PRICE, RES.SWITCHBOARD_PRICE + 32)
    );
    const switchboardTwap = new PublicKey(
      data.subarray(RES.SWITCHBOARD_TWAP, RES.SWITCHBOARD_TWAP + 32)
    );
    const pythOracle = new PublicKey(
      data.subarray(RES.PYTH_ORACLE, RES.PYTH_ORACLE + 32)
    );

    return {
      address: pubkey,
      liquidityMint,
      liquiditySupplyVault,
      liquidityFeeVault,
      liquidityTokenProgram,
      liquidityMintDecimals,
      collateralMint,
      collateralSupplyVault,
      farmCollateral,
      farmDebt,
      scopePriceFeed,
      switchboardPrice,
      switchboardTwap,
      pythOracle,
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
    slippageBps: number,
    swapMode: "ExactIn" | "ExactOut" = "ExactIn"
  ): Promise<{ instructions: TransactionInstruction[]; altAddresses: string[] }> {
    const quoteParams = new URLSearchParams({
      inputMint: inputMint.toBase58(),
      outputMint: outputMint.toBase58(),
      amount: amountRaw,
      slippageBps: slippageBps.toString(),
      swapMode,
      onlyDirectRoutes: "false",
    });

    const headers: Record<string, string> = {};
    if (this.config.jupiterApiKey) {
      headers["x-api-key"] = this.config.jupiterApiKey;
    }

    const quoteRes = await fetch(`${JUPITER_QUOTE_URL}?${quoteParams}`, { headers });
    if (!quoteRes.ok) {
      throw new Error(
        `Jupiter quote failed: ${quoteRes.status} ${await quoteRes.text()}`
      );
    }
    const quoteData = await quoteRes.json();

    const swapRes = await fetch(JUPITER_SWAP_IX_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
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
    const altAddresses = swapData.addressLookupTableAddresses ?? [];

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

    return { instructions, altAddresses };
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
