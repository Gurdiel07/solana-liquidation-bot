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
import { BorshCoder } from "@coral-xyz/anchor";
import { MARGINFI_IDL, getConfig } from "@mrgnlabs/marginfi-client-v2";
import BigNumber from "bignumber.js";
import { createHash } from "crypto";
import { LiquidationOpportunity, BotConfig, Protocol } from "../types";
import { PROTOCOL_CONFIGS, TOKEN_MINTS } from "../config/constants";
import { getConnection, getWallet } from "../utils/rpc";
import { createModuleLogger } from "../utils/logger";

const log = createModuleLogger("MARGINFI_LIQ");

// ─── Program & Group ───

const MARGINFI_PROGRAM_ID = PROTOCOL_CONFIGS[Protocol.MARGINFI].programId;
const USDC_MINT = TOKEN_MINTS.USDC;

const MARGINFI_PRODUCTION_CONFIG = getConfig("production");
const DEFAULT_MARGINFI_GROUP = MARGINFI_PRODUCTION_CONFIG.groupPk;

// ─── Jupiter v6 API ───

const BANK_CODER = new BorshCoder(MARGINFI_IDL);

const JUPITER_QUOTE_URL = "https://api.jup.ag/swap/v1/quote";
const JUPITER_SWAP_IX_URL = "https://api.jup.ag/swap/v1/swap-instructions";
const DEFAULT_SLIPPAGE_BPS = 50; // 0.5%

// ─── PDA Seeds (from marginfi-v2 constants.rs) ───

const LIQUIDITY_VAULT_SEED = "liquidity_vault";
const LIQUIDITY_VAULT_AUTH_SEED = "liquidity_vault_auth";
const INSURANCE_VAULT_SEED = "insurance_vault";

// ─── Bank Account Layout Offsets (zero-copy) ───
// Verified via scanner/marginfi-scanner.ts: [8..40]=group, [40..72]=mint

const BANK_GROUP_OFFSET = 8;
const BANK_MINT_OFFSET = 40;

// ─── MarginFi Account Layout ───
// Verified via scanner: balance entries start at 72, each 152 bytes

const MFI_ACCOUNT_BALANCE_START = 72;
const BALANCE_ENTRY_SIZE = 152;
const BALANCE_BANK_KEY_OFFSET = 8;
const MAX_BALANCES = 16;

// ─── Anchor Discriminators ───

function anchorDiscriminator(instructionName: string): Buffer {
  return createHash("sha256")
    .update(`global:${instructionName}`)
    .digest()
    .subarray(0, 8);
}

function anchorAccountDiscriminator(accountName: string): Buffer {
  return createHash("sha256")
    .update(`account:${accountName}`)
    .digest()
    .subarray(0, 8);
}

const IX_LIQUIDATE = anchorDiscriminator("lending_account_liquidate");
const IX_WITHDRAW = anchorDiscriminator("lending_account_withdraw");
const IX_BORROW = anchorDiscriminator("lending_account_borrow");
const BANK_DISCRIMINATOR = anchorAccountDiscriminator("Bank");

// ─── Types ───

export interface BankMeta {
  address: PublicKey;
  mint: PublicKey;
  group: PublicKey;
  oracleKey: PublicKey;
  liquidityVault: PublicKey;
  liquidityVaultAuthority: PublicKey;
  insuranceVault: PublicKey;
  assetTag: number; // 0=DEFAULT, 1=SOL, 2=STAKED, 3=KAMINO, 4=DRIFT, 5=SOLEND
}

export interface MarginFiLiquidatorOptions {
  marginfiGroup?: PublicKey;
  liquidatorAccount?: PublicKey;
  /** bank address (base58) → on-chain oracle pubkey */
  oracleOverrides?: Map<string, PublicKey>;
}

interface JupiterIxPayload {
  programId: string;
  accounts: { pubkey: string; isSigner: boolean; isWritable: boolean }[];
  data: string;
}

interface JupiterQuoteResponse {
  outAmount: string;
  priceImpactPct: string;
  [key: string]: unknown;
}

interface JupiterSwapIxResponse {
  setupInstructions?: JupiterIxPayload[];
  swapInstruction?: JupiterIxPayload;
  cleanupInstruction?: JupiterIxPayload;
  addressLookupTableAddresses?: string[];
}

// ─── Class ───

export class MarginFiLiquidator {
  private connection: Connection;
  private wallet: Keypair;
  private config: BotConfig;
  private marginfiGroup: PublicKey;
  private liquidatorAccount: PublicKey | null;

  /** token-mint (base58) → BankMeta */
  private mintToBankMeta = new Map<string, BankMeta>();
  /** bank address (base58) → BankMeta */
  private addressToBankMeta = new Map<string, BankMeta>();
  /** Manual oracle overrides keyed by bank address */
  private oracleOverrides: Map<string, PublicKey>;

  get liquidatorAccountKey(): PublicKey | null {
    return this.liquidatorAccount;
  }
  get group(): PublicKey {
    return this.marginfiGroup;
  }
  get walletKeypair(): Keypair {
    return this.wallet;
  }
  get conn(): Connection {
    return this.connection;
  }
  get banksByMint(): ReadonlyMap<string, BankMeta> {
    return this.mintToBankMeta;
  }
  get banksByAddress(): ReadonlyMap<string, BankMeta> {
    return this.addressToBankMeta;
  }

  constructor(config: BotConfig, options?: MarginFiLiquidatorOptions) {
    this.config = config;
    this.connection = getConnection(config);
    this.wallet = getWallet(config);
    this.marginfiGroup = options?.marginfiGroup ?? DEFAULT_MARGINFI_GROUP;
    this.liquidatorAccount =
      options?.liquidatorAccount ??
      (process.env.LIQUIDATOR_MARGINFI_ACCOUNT
        ? new PublicKey(process.env.LIQUIDATOR_MARGINFI_ACCOUNT)
        : null);
    this.oracleOverrides = options?.oracleOverrides ?? new Map();
  }

  setLiquidatorAccount(account: PublicKey): void {
    this.liquidatorAccount = account;
    log.info(
      `Liquidator MarginFi account: ${account.toBase58().slice(0, 8)}...`
    );
  }

  // ──────────────────────────────────────────────
  // Initialization – warm the bank cache
  // ──────────────────────────────────────────────

  /**
   * Fetch all Bank accounts belonging to our marginfi group and cache them.
   * In simulate mode, auto-discovers a liquidator account if none is configured.
   * Call once at startup before executing liquidations.
   */
  async initialize(): Promise<void> {
    log.info("Warming bank cache for group " + this.marginfiGroup.toBase58().slice(0, 8) + "...");

    const stubs = await this.connection.getProgramAccounts(MARGINFI_PROGRAM_ID, {
      filters: [
        { memcmp: { offset: 0, bytes: BANK_DISCRIMINATOR.toString("base64"), encoding: "base64" } },
      ],
      dataSlice: { offset: 0, length: 0 },
    });

    log.info(`Found ${stubs.length} bank accounts — fetching data...`);

    const bankPks = stubs.map((s) => s.pubkey);
    const BATCH = 100;
    for (let i = 0; i < bankPks.length; i += BATCH) {
      const batch = bankPks.slice(i, i + BATCH);
      let infos;
      try {
        infos = await this.connection.getMultipleAccountsInfo(batch);
      } catch (err) {
        log.warn(`Bank batch fetch failed at offset ${i}: ${err}`);
        continue;
      }
      for (let j = 0; j < batch.length; j++) {
        const info = infos[j];
        if (!info) continue;
        try {
          const meta = this.parseBankAccount(batch[j], info.data);
          if (meta && meta.group.toBase58() === this.marginfiGroup.toBase58()) {
            this.addressToBankMeta.set(meta.address.toBase58(), meta);
            const mintStr = meta.mint.toBase58();
            const existing = this.mintToBankMeta.get(mintStr);
            const isStandard = meta.assetTag <= 2;
            if (!existing || (isStandard && existing.assetTag > 2)) {
              this.mintToBankMeta.set(mintStr, meta);
            }
          }
        } catch {
          // Skip malformed bank accounts
        }
      }
    }

    log.info(`Bank cache ready – ${this.mintToBankMeta.size} banks loaded`);

    if (this.config.mode === "simulate" && !this.liquidatorAccount) {
      await this.discoverSimulateLiquidatorAccount();
    }
  }

  /**
   * For simulate mode: find any existing MarginFi account on mainnet to use as
   * the liquidator account placeholder. The simulation uses sigVerify:false so
   * we don't need authority over the account.
   */
  private async discoverSimulateLiquidatorAccount(): Promise<void> {
    log.info("[SIMULATE] No liquidator account configured — discovering one from mainnet...");

    const disc = anchorAccountDiscriminator("MarginfiAccount");

    const results = await this.connection.getProgramAccounts(MARGINFI_PROGRAM_ID, {
      filters: [
        {
          memcmp: {
            offset: 0,
            bytes: disc.toString("base64"),
            encoding: "base64",
          },
        },
        {
          memcmp: {
            offset: 8,
            bytes: this.marginfiGroup.toBase58(),
          },
        },
      ],
      dataSlice: { offset: 0, length: 0 },
    });

    if (results.length > 0) {
      const picked = results[0].pubkey;
      this.liquidatorAccount = picked;
      log.info(
        `[SIMULATE] Using discovered MarginFi account: ${picked.toBase58()} ` +
          `(from ${results.length} accounts)`
      );
    } else {
      log.warn("[SIMULATE] No MarginFi accounts found on mainnet. Liquidation simulations will fail.");
    }
  }

  // ──────────────────────────────────────────────
  // Main entry – build full instruction set
  // ──────────────────────────────────────────────

  /**
   * Build the complete instruction sequence for a MarginFi v2 liquidation:
   *   1. `lending_account_liquidate`  (internal accounting)
   *   2. `lending_account_withdraw`   (move collateral to wallet)
   *   3. Jupiter swap                 (collateral → USDC)
   */
  async buildLiquidationInstructions(
    opportunity: LiquidationOpportunity
  ): Promise<{ instructions: TransactionInstruction[]; altAddresses: string[] }> {
    if (!this.liquidatorAccount) {
      throw new Error(
        "Liquidator MarginFi account not configured. " +
          "Set LIQUIDATOR_MARGINFI_ACCOUNT env or call setLiquidatorAccount()."
      );
    }

    const valid = await this.validateBankReferences(
      opportunity.position.accountAddress
    );
    if (!valid) {
      throw new Error("Liquidatee account references invalid/deprecated banks");
    }

    const { position, debtToRepay, collateralToReceive } = opportunity;

    log.info(
      `Building liquidation: asset=${collateralToReceive.symbol} ` +
        `liab=${debtToRepay.symbol} account=${position.accountAddress.toBase58().slice(0, 8)}...`
    );

    // --- Resolve bank metadata ---

    const assetBank = await this.resolveBankForMint(collateralToReceive.mint);
    const liabBank = await this.resolveBankForMint(debtToRepay.mint);

    if (!assetBank || !liabBank) {
      throw new Error(
        `Bank resolution failed – asset: ${!!assetBank}, liab: ${!!liabBank}. ` +
          `Ensure initialize() was called.`
      );
    }

    // --- Compute the collateral amount to liquidate ---
    // collateralToReceive.amount is in human-readable units (e.g. 0.001 SOL).
    // On-chain instructions require raw token units (lamports), so scale by 10^decimals.

    const decimals = collateralToReceive.decimals || 6;
    const assetAmountBn = collateralToReceive.amount
      .times(new BigNumber(10).pow(decimals))
      .integerValue(BigNumber.ROUND_DOWN);
    if (assetAmountBn.lte(0)) {
      throw new Error(
        `Asset amount must be > 0 (raw=${assetAmountBn.toFixed(0)}, ` +
          `human=${collateralToReceive.amount.toFixed(8)}, decimals=${decimals})`
      );
    }
    const assetAmount = BigInt(assetAmountBn.toFixed(0));

    log.info(
      `Asset amount: ${collateralToReceive.amount.toFixed(6)} ${collateralToReceive.symbol} ` +
        `→ ${assetAmountBn.toFixed(0)} raw (${decimals} decimals)`
    );

    // --- Observation accounts (remaining accounts for risk engine) ---

    const liquidatorBankKeys = await this.extractActiveBankKeys(
      this.liquidatorAccount
    );
    const liquidateeBankKeys = await this.extractActiveBankKeys(
      position.accountAddress
    );

    const liquidatorObsAccounts = await this.buildObservationMetas(
      liquidatorBankKeys
    );
    const liquidateeObsAccounts = await this.buildObservationMetas(
      liquidateeBankKeys
    );

    // --- 1. Liquidation instruction ---

    const liquidateIx = this.buildLiquidateIx({
      assetBank,
      liabBank,
      liquidateeAccount: position.accountAddress,
      assetAmount,
      liquidatorObsAccounts,
      liquidateeObsAccounts,
    });

    const instructions: TransactionInstruction[] = [liquidateIx];

    // --- 2. Withdraw collateral to wallet ATA ---

    const destinationAta = getAssociatedTokenAddressSync(
      collateralToReceive.mint,
      this.wallet.publicKey
    );

    const withdrawObsAccounts = await this.buildObservationMetas(
      liquidatorBankKeys
    );

    const withdrawIx = this.buildWithdrawIx({
      bank: assetBank,
      amount: assetAmount,
      destinationAta,
      observationAccounts: withdrawObsAccounts,
    });

    instructions.push(withdrawIx);

    // --- 3. Jupiter swap (collateral → USDC) ---

    let altAddresses: string[] = [];

    if (!collateralToReceive.mint.equals(USDC_MINT)) {
      try {
        const swapResult = await this.buildJupiterSwapIxs(
          collateralToReceive.mint,
          USDC_MINT,
          assetAmountBn.toFixed(0),
          DEFAULT_SLIPPAGE_BPS
        );
        instructions.push(...swapResult.instructions);
        altAddresses = swapResult.altAddresses;
        log.info(`Jupiter swap attached: ${collateralToReceive.symbol} → USDC (${altAddresses.length} ALTs)`);
      } catch (err) {
        log.warn(
          `Jupiter swap unavailable – returning liquidation-only IXs: ${err}`
        );
      }
    } else {
      log.info("Collateral is USDC – no swap needed");
    }

    log.info(`Instruction set ready: ${instructions.length} IXs`);
    return { instructions, altAddresses };
  }

  /**
   * Build a flash-loan-powered liquidation instruction sequence.
   * Delegates to FlashLoanBuilder for the atomic TX structure.
   * @param ixOffset Number of IXs prepended by the caller (e.g. 2 for compute budget)
   */
  async validateBankReferences(
    accountAddress: PublicKey
  ): Promise<boolean> {
    const bankKeys = await this.extractActiveBankKeys(accountAddress);
    for (const bk of bankKeys) {
      const meta = this.addressToBankMeta.get(bk.toBase58());
      if (!meta || !meta.group.equals(this.marginfiGroup)) {
        log.debug(
          `Account ${accountAddress.toBase58().slice(0, 8)}... references ` +
          `invalid bank ${bk.toBase58().slice(0, 8)}... — skipping liquidation`
        );
        return false;
      }
    }
    return true;
  }

  async buildFlashLoanLiquidationTx(
    opportunity: LiquidationOpportunity,
    ixOffset = 2
  ): Promise<{ instructions: TransactionInstruction[]; altAddresses: string[] }> {
    if (!this.liquidatorAccount) {
      throw new Error(
        "Liquidator MarginFi account not configured. " +
          "Set LIQUIDATOR_MARGINFI_ACCOUNT env or call setLiquidatorAccount()."
      );
    }

    const valid = await this.validateBankReferences(
      opportunity.position.accountAddress
    );
    if (!valid) {
      throw new Error("Liquidatee account references invalid/deprecated banks");
    }

    const { FlashLoanBuilder } = await import("./flash-loan-builder");
    const builder = new FlashLoanBuilder(this);
    return builder.buildFlashLoanLiquidation(opportunity, ixOffset);
  }

  // ──────────────────────────────────────────────
  // Instruction builders
  // ──────────────────────────────────────────────

  /**
   * Build the MarginFi v2 `lending_account_liquidate` instruction.
   *
   * Accounts (in order):
   *   0  marginfi_group
   *   1  asset_bank          (mut)
   *   2  liab_bank           (mut)
   *   3  liquidator_account  (mut)
   *   4  signer              (signer)
   *   5  liquidatee_account  (mut)
   *   6  bank_liquidity_vault_authority
   *   7  bank_liquidity_vault (mut)
   *   8  bank_insurance_vault (mut)
   *   9  token_program
   *
   * Remaining accounts:
   *   [asset_oracle, liab_oracle, liquidator_obs..., liquidatee_obs...]
   *
   * Data: [8B discriminator][8B asset_amount u64 LE][1B liquidatee_accounts][1B liquidator_accounts]
   */
  buildLiquidateIx(params: {
    assetBank: BankMeta;
    liabBank: BankMeta;
    liquidateeAccount: PublicKey;
    assetAmount: bigint;
    liquidatorObsAccounts: AccountMeta[];
    liquidateeObsAccounts: AccountMeta[];
  }): TransactionInstruction {
    const {
      assetBank,
      liabBank,
      liquidateeAccount,
      assetAmount,
      liquidatorObsAccounts,
      liquidateeObsAccounts,
    } = params;

    // --- Data buffer ---
    // discriminator (8) + asset_amount u64 (8) + liquidatee_accounts u8 (1) + liquidator_accounts u8 (1)
    const data = Buffer.alloc(18);
    IX_LIQUIDATE.copy(data, 0);
    data.writeBigUInt64LE(assetAmount, 8);
    data.writeUInt8(liquidateeObsAccounts.length, 16);
    data.writeUInt8(liquidatorObsAccounts.length, 17);

    // --- Named accounts ---
    const keys: AccountMeta[] = [
      { pubkey: this.marginfiGroup, isSigner: false, isWritable: false },
      { pubkey: assetBank.address, isSigner: false, isWritable: true },
      { pubkey: liabBank.address, isSigner: false, isWritable: true },
      {
        pubkey: this.liquidatorAccount!,
        isSigner: false,
        isWritable: true,
      },
      { pubkey: this.wallet.publicKey, isSigner: true, isWritable: false },
      { pubkey: liquidateeAccount, isSigner: false, isWritable: true },
      {
        pubkey: liabBank.liquidityVaultAuthority,
        isSigner: false,
        isWritable: false,
      },
      {
        pubkey: liabBank.liquidityVault,
        isSigner: false,
        isWritable: true,
      },
      {
        pubkey: liabBank.insuranceVault,
        isSigner: false,
        isWritable: true,
      },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ];

    // --- Remaining accounts: oracles + observations ---
    const remaining: AccountMeta[] = [
      { pubkey: assetBank.oracleKey, isSigner: false, isWritable: false },
      { pubkey: liabBank.oracleKey, isSigner: false, isWritable: false },
      ...liquidatorObsAccounts,
      ...liquidateeObsAccounts,
    ];

    log.debug(
      `liquidate IX: asset_amount=${assetAmount} ` +
        `liq_obs=${liquidatorObsAccounts.length} liqee_obs=${liquidateeObsAccounts.length}`
    );

    return new TransactionInstruction({
      programId: MARGINFI_PROGRAM_ID,
      keys: [...keys, ...remaining],
      data,
    });
  }

  /**
   * Build the MarginFi v2 `lending_account_withdraw` instruction.
   *
   * Accounts:
   *   0  marginfi_group
   *   1  marginfi_account  (mut)
   *   2  signer            (signer)
   *   3  bank              (mut)
   *   4  destination_token_account (mut)
   *   5  bank_liquidity_vault_authority
   *   6  bank_liquidity_vault (mut)
   *   7  token_program
   *
   * Remaining: [bank_oracle, observation_accounts...]
   *
   * Data: [8B discriminator][8B amount u64 LE][1B withdraw_all flag]
   */
  buildWithdrawIx(params: {
    bank: BankMeta;
    amount: bigint;
    destinationAta: PublicKey;
    observationAccounts: AccountMeta[];
  }): TransactionInstruction {
    const { bank, amount, destinationAta, observationAccounts } = params;

    const data = Buffer.alloc(17);
    IX_WITHDRAW.copy(data, 0);
    data.writeBigUInt64LE(amount, 8);
    data.writeUInt8(0, 16); // withdraw_all = false

    const keys: AccountMeta[] = [
      { pubkey: this.marginfiGroup, isSigner: false, isWritable: false },
      {
        pubkey: this.liquidatorAccount!,
        isSigner: false,
        isWritable: true,
      },
      { pubkey: this.wallet.publicKey, isSigner: true, isWritable: false },
      { pubkey: bank.address, isSigner: false, isWritable: true },
      { pubkey: destinationAta, isSigner: false, isWritable: true },
      {
        pubkey: bank.liquidityVaultAuthority,
        isSigner: false,
        isWritable: false,
      },
      { pubkey: bank.liquidityVault, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ];

    const remaining: AccountMeta[] = [
      { pubkey: bank.oracleKey, isSigner: false, isWritable: false },
      ...observationAccounts,
    ];

    return new TransactionInstruction({
      programId: MARGINFI_PROGRAM_ID,
      keys: [...keys, ...remaining],
      data,
    });
  }

  buildBorrowIx(params: {
    bank: BankMeta;
    amount: bigint;
    destinationAta: PublicKey;
    observationAccounts: AccountMeta[];
  }): TransactionInstruction {
    const { bank, amount, destinationAta, observationAccounts } = params;

    const data = Buffer.alloc(16);
    IX_BORROW.copy(data, 0);
    data.writeBigUInt64LE(amount, 8);

    const keys: AccountMeta[] = [
      { pubkey: this.marginfiGroup, isSigner: false, isWritable: false },
      {
        pubkey: this.liquidatorAccount!,
        isSigner: false,
        isWritable: true,
      },
      { pubkey: this.wallet.publicKey, isSigner: true, isWritable: false },
      { pubkey: bank.address, isSigner: false, isWritable: true },
      { pubkey: destinationAta, isSigner: false, isWritable: true },
      {
        pubkey: bank.liquidityVaultAuthority,
        isSigner: false,
        isWritable: false,
      },
      { pubkey: bank.liquidityVault, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ];

    const remaining: AccountMeta[] = [
      { pubkey: bank.oracleKey, isSigner: false, isWritable: false },
      ...observationAccounts,
    ];

    return new TransactionInstruction({
      programId: MARGINFI_PROGRAM_ID,
      keys: [...keys, ...remaining],
      data,
    });
  }

  // ──────────────────────────────────────────────
  // Jupiter v6 integration
  // ──────────────────────────────────────────────

  /**
   * Fetch swap instructions from Jupiter v6 API.
   * Returns setup IXs + swap IX + cleanup IXs (all parsed into web3 format).
   */
  async buildJupiterSwapIxs(
    inputMint: PublicKey,
    outputMint: PublicKey,
    amountRaw: string,
    slippageBps: number,
    options?: { maxAccounts?: number; onlyDirectRoutes?: boolean; swapMode?: "ExactIn" | "ExactOut" }
  ): Promise<{ instructions: TransactionInstruction[]; altAddresses: string[] }> {
    const quoteParams = new URLSearchParams({
      inputMint: inputMint.toBase58(),
      outputMint: outputMint.toBase58(),
      amount: amountRaw,
      slippageBps: slippageBps.toString(),
      onlyDirectRoutes: (options?.onlyDirectRoutes ?? false).toString(),
    });
    if (options?.swapMode) {
      quoteParams.set("swapMode", options.swapMode);
    }
    if (options?.maxAccounts) {
      quoteParams.set("maxAccounts", options.maxAccounts.toString());
    }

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
    const quoteData = (await quoteRes.json()) as JupiterQuoteResponse;

    log.debug(
      `Jupiter quote: in=${amountRaw} out=${quoteData.outAmount} ` +
        `priceImpact=${quoteData.priceImpactPct}`
    );

    // 2. Get swap instructions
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

    // 3. Parse into TransactionInstruction[]
    const instructions: TransactionInstruction[] = [];

    if (swapData.setupInstructions) {
      for (const ix of swapData.setupInstructions) {
        instructions.push(MarginFiLiquidator.deserializeJupiterIx(ix));
      }
    }

    if (swapData.swapInstruction) {
      instructions.push(
        MarginFiLiquidator.deserializeJupiterIx(swapData.swapInstruction)
      );
    }

    if (swapData.cleanupInstruction) {
      instructions.push(
        MarginFiLiquidator.deserializeJupiterIx(swapData.cleanupInstruction)
      );
    }

    return { instructions, altAddresses };
  }

  // ──────────────────────────────────────────────
  // Bank resolution
  // ──────────────────────────────────────────────

  /**
   * Look up BankMeta by token mint. Tries cache first, then fetches on-chain.
   */
  async resolveBankForMint(
    mint: PublicKey
  ): Promise<BankMeta | null> {
    const mintStr = mint.toBase58();
    const cached = this.mintToBankMeta.get(mintStr);
    if (cached) return cached;

    // Cache miss – re-initialize
    log.warn(`Bank for mint ${mintStr.slice(0, 8)}... not cached; refetching`);
    await this.initialize();
    return this.mintToBankMeta.get(mintStr) ?? null;
  }

  /**
   * Parse a raw Bank account into BankMeta.
   * Uses BorshCoder (IDL-based) for reliable field extraction, then derives
   * vault PDAs deterministically from the bank address.
   */
  private parseBankAccount(
    pubkey: PublicKey,
    data: Buffer
  ): BankMeta | null {
    if (data.length < 80) return null;

    let group: PublicKey;
    let mint: PublicKey;
    let oracleKey: PublicKey = PublicKey.default;
    let assetTag = 0;

    try {
      const decoded: Record<string, unknown> = BANK_CODER.accounts.decode("Bank", data);

      group = decoded.group as PublicKey;
      mint = decoded.mint as PublicKey;

      const config = decoded.config as Record<string, unknown> | undefined;
      if (config) {
        const keys = (config.oracle_keys ?? config.oracleKeys) as PublicKey[] | undefined;
        if (keys) {
          for (const k of keys) {
            if (k && !k.equals(PublicKey.default)) {
              oracleKey = k;
              break;
            }
          }
        }
        const tag = config.asset_tag ?? config.assetTag;
        if (typeof tag === "number") {
          assetTag = tag;
        } else if (tag && typeof tag === "object") {
          const tagObj = tag as Record<string, unknown>;
          if ("default" in tagObj) assetTag = 0;
          else if ("sol" in tagObj) assetTag = 1;
          else if ("staked" in tagObj) assetTag = 2;
          else if ("kamino" in tagObj) assetTag = 3;
          else if ("drift" in tagObj) assetTag = 4;
          else if ("solend" in tagObj) assetTag = 5;
        }
      }
    } catch {
      group = new PublicKey(data.subarray(BANK_GROUP_OFFSET, BANK_GROUP_OFFSET + 32));
      mint = new PublicKey(data.subarray(BANK_MINT_OFFSET, BANK_MINT_OFFSET + 32));
    }

    const [liquidityVault] = PublicKey.findProgramAddressSync(
      [Buffer.from(LIQUIDITY_VAULT_SEED), pubkey.toBuffer()],
      MARGINFI_PROGRAM_ID
    );
    const [liquidityVaultAuthority] = PublicKey.findProgramAddressSync(
      [Buffer.from(LIQUIDITY_VAULT_AUTH_SEED), pubkey.toBuffer()],
      MARGINFI_PROGRAM_ID
    );
    const [insuranceVault] = PublicKey.findProgramAddressSync(
      [Buffer.from(INSURANCE_VAULT_SEED), pubkey.toBuffer()],
      MARGINFI_PROGRAM_ID
    );

    const addrStr = pubkey.toBase58();
    oracleKey = this.oracleOverrides.get(addrStr) ?? oracleKey;

    if (oracleKey.equals(PublicKey.default)) {
      oracleKey = this.tryParseOracleFromBank(data) ?? PublicKey.default;
    }

    if (oracleKey.equals(PublicKey.default)) {
      log.debug(
        `No oracle resolved for bank ${addrStr.slice(0, 8)}... ` +
          `(mint ${mint.toBase58().slice(0, 8)}...). Set an override if needed.`
      );
    }

    return {
      address: pubkey,
      mint,
      group,
      oracleKey,
      liquidityVault,
      liquidityVaultAuthority,
      insuranceVault,
      assetTag,
    };
  }

  private tryParseOracleFromBank(data: Buffer): PublicKey | null {
    const SEARCH_START = 440;
    const SEARCH_END = Math.min(data.length - 32, 720);

    for (let off = SEARCH_START; off <= SEARCH_END; off += 32) {
      const slice = data.subarray(off, off + 32);
      if (slice.every((b) => b === 0)) continue;

      const candidate = new PublicKey(slice);
      const candidateStr = candidate.toBase58();

      if (
        candidateStr === MARGINFI_PROGRAM_ID.toBase58() ||
        candidateStr === TOKEN_PROGRAM_ID.toBase58() ||
        candidateStr === this.marginfiGroup.toBase58() ||
        candidateStr === PublicKey.default.toBase58()
      ) {
        continue;
      }

      return candidate;
    }

    return null;
  }

  // ──────────────────────────────────────────────
  // MarginFi account parsing
  // ──────────────────────────────────────────────

  /**
   * Read a MarginFi lending account on-chain and return the pubkeys of banks
   * where the account has active (non-zero) balances.  These are needed as
   * "observation accounts" in the liquidation remaining accounts.
   */
  async extractActiveBankKeys(
    marginfiAccount: PublicKey
  ): Promise<PublicKey[]> {
    const accountInfo = await this.connection.getAccountInfo(marginfiAccount);
    if (!accountInfo) {
      log.warn(
        `MarginFi account ${marginfiAccount.toBase58().slice(0, 8)}... not found on-chain`
      );
      return [];
    }

    const data = accountInfo.data;
    const bankKeys: PublicKey[] = [];

    for (let i = 0; i < MAX_BALANCES; i++) {
      const entryOffset = MFI_ACCOUNT_BALANCE_START + i * BALANCE_ENTRY_SIZE;
      if (entryOffset + BALANCE_BANK_KEY_OFFSET + 32 > data.length) break;

      const bankKeySlice = data.subarray(
        entryOffset + BALANCE_BANK_KEY_OFFSET,
        entryOffset + BALANCE_BANK_KEY_OFFSET + 32
      );
      if (bankKeySlice.every((b) => b === 0)) continue;

      bankKeys.push(new PublicKey(bankKeySlice));
    }

    return bankKeys;
  }

  /**
   * Build AccountMeta[] for observation / remaining accounts.
   * For each active bank key: include [bank_address, oracle_key].
   */
  async buildObservationMetas(
    bankKeys: PublicKey[]
  ): Promise<AccountMeta[]> {
    const metas: AccountMeta[] = [];
    const defaultKey = PublicKey.default.toBase58();

    for (const bankKey of bankKeys) {
      const bankStr = bankKey.toBase58();
      if (bankStr === defaultKey) continue;

      let meta = this.addressToBankMeta.get(bankStr);

      if (!meta) {
        const info = await this.connection.getAccountInfo(bankKey);
        if (!info || !info.owner.equals(MARGINFI_PROGRAM_ID)) {
          log.debug(`Skipping observation bank ${bankStr.slice(0, 8)}... (not MarginFi-owned)`);
          continue;
        }
        meta = this.parseBankAccount(bankKey, info.data) ?? undefined;
        if (meta) {
          this.addressToBankMeta.set(bankStr, meta);
          this.mintToBankMeta.set(meta.mint.toBase58(), meta);
        }
      }

      if (!meta) continue;

      if (!meta.group.equals(this.marginfiGroup)) {
        log.debug(`Skipping observation bank ${bankStr.slice(0, 8)}... (wrong group)`);
        continue;
      }

      metas.push({
        pubkey: bankKey,
        isSigner: false,
        isWritable: false,
      });

      if (!meta.oracleKey.equals(PublicKey.default)) {
        metas.push({
          pubkey: meta.oracleKey,
          isSigner: false,
          isWritable: false,
        });
      }
    }

    return metas;
  }

  // ──────────────────────────────────────────────
  // Helpers
  // ──────────────────────────────────────────────

  /**
   * Convert a Jupiter API instruction object into a web3.js TransactionInstruction.
   */
  private static deserializeJupiterIx(ix: JupiterIxPayload): TransactionInstruction {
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

  /** Expose the bank cache size for diagnostics. */
  get bankCacheSize(): number {
    return this.mintToBankMeta.size;
  }
}
