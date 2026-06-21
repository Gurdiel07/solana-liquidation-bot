import {
  PublicKey,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  TransactionInstruction,
  AccountMeta,
} from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import BigNumber from "bignumber.js";
import { createHash } from "crypto";
import { LiquidationOpportunity, Protocol } from "../types";
import { PROTOCOL_CONFIGS } from "../config/constants";
import { createModuleLogger } from "../utils/logger";
import type { MarginFiLiquidator, BankMeta } from "./marginfi-liquidator";

const log = createModuleLogger("FLASH_LOAN");

const MARGINFI_PROGRAM_ID = PROTOCOL_CONFIGS[Protocol.MARGINFI].programId;
const DEFAULT_SLIPPAGE_BPS = 50;

// ─── Anchor discriminators ───

function anchorDiscriminator(name: string): Buffer {
  return createHash("sha256")
    .update(`global:${name}`)
    .digest()
    .subarray(0, 8);
}

const IX_START_FLASHLOAN = anchorDiscriminator(
  "lending_account_start_flashloan"
);
const IX_END_FLASHLOAN = anchorDiscriminator("lending_account_end_flashloan");
const IX_REPAY = anchorDiscriminator("lending_account_repay");

// ─── Flash Loan Builder ───

export class FlashLoanBuilder {
  constructor(private liquidator: MarginFiLiquidator) {}

  /**
   * Build the complete atomic flash-loan liquidation instruction sequence:
   *   1. LendingAccountStartFlashloan
   *   2. LendingAccountLiquidate
   *   3. LendingAccountWithdraw  (collateral → wallet)
   *   4. Jupiter swap            (collateral → debt token)
   *   5. LendingAccountRepay     (debt token → MarginFi)
   *   6. LendingAccountEndFlashloan
   *
   * @param ixOffset Number of instructions prepended by the caller (compute budget = 2)
   */
  async buildFlashLoanLiquidation(
    opportunity: LiquidationOpportunity,
    ixOffset = 2
  ): Promise<{ instructions: TransactionInstruction[]; altAddresses: string[] }> {
    const account = this.liquidator.liquidatorAccountKey;
    if (!account) {
      throw new Error("No liquidator MarginFi account configured");
    }

    const { position, debtToRepay, collateralToReceive } = opportunity;

    log.info(
      `Building atomic liquidation: borrow ${debtToRepay.amount.toFixed(4)} ${debtToRepay.symbol} → ` +
        `liquidate → swap ${collateralToReceive.symbol}→${debtToRepay.symbol} → repay`
    );

    // ── Resolve bank metadata ──

    const assetBank = await this.liquidator.resolveBankForMint(
      collateralToReceive.mint
    );
    const liabBank = await this.liquidator.resolveBankForMint(debtToRepay.mint);
    if (!assetBank || !liabBank) {
      throw new Error(
        `Bank resolution failed – asset: ${!!assetBank}, liab: ${!!liabBank}`
      );
    }

    // ── Compute raw amounts ──

    const collateralDecimals = collateralToReceive.decimals || 6;
    const assetRawBn = collateralToReceive.amount
      .times(new BigNumber(10).pow(collateralDecimals))
      .integerValue(BigNumber.ROUND_DOWN);
    if (assetRawBn.lte(0)) {
      throw new Error(
        `Asset amount must be > 0 (raw=${assetRawBn.toFixed(0)}, ` +
          `human=${collateralToReceive.amount.toFixed(8)}, decimals=${collateralDecimals})`
      );
    }
    const assetAmount = BigInt(assetRawBn.toFixed(0));

    const debtDecimals = debtToRepay.decimals || 6;
    const debtRawBn = debtToRepay.amount
      .times(new BigNumber(10).pow(debtDecimals))
      .times(1.005) // 0.5% buffer for flash loan fee + rounding
      .integerValue(BigNumber.ROUND_UP);
    const repayAmount = BigInt(debtRawBn.toFixed(0));

    log.info(
      `Collateral: ${collateralToReceive.amount.toFixed(6)} ${collateralToReceive.symbol} → ${assetRawBn.toFixed(0)} raw | ` +
        `Debt repay: ${debtToRepay.amount.toFixed(6)} ${debtToRepay.symbol} → ${debtRawBn.toFixed(0)} raw (+0.5% buffer)`
    );

    // ── Observation accounts ──

    const liquidatorBankKeys = await this.liquidator.extractActiveBankKeys(
      account
    );
    const liquidateeBankKeys = await this.liquidator.extractActiveBankKeys(
      position.accountAddress
    );

    const allLiquidatorBanks = mergeUniquePubkeys(liquidatorBankKeys, [
      assetBank.address,
      liabBank.address,
    ]);

    const liquidatorObsAccounts =
      await this.liquidator.buildObservationMetas(liquidatorBankKeys);
    const liquidateeObsAccounts =
      await this.liquidator.buildObservationMetas(liquidateeBankKeys);
    const endFlashloanObs =
      await this.liquidator.buildObservationMetas(allLiquidatorBanks);

    // ── Build instruction sequence ──

    const ixs: TransactionInstruction[] = [];
    const walletPk = this.liquidator.walletKeypair.publicKey;
    let altAddresses: string[] = [];

    // 1. StartFlashloan (placeholder end_index, patched below)
    const startIx = this.buildStartFlashloanIx(account, walletPk, 0);
    ixs.push(startIx);

    // 2. Liquidate
    ixs.push(
      this.liquidator.buildLiquidateIx({
        assetBank,
        liabBank,
        liquidateeAccount: position.accountAddress,
        assetAmount,
        liquidatorObsAccounts,
        liquidateeObsAccounts,
      })
    );

    // 3. Withdraw collateral to wallet ATA
    const collateralAta = getAssociatedTokenAddressSync(
      collateralToReceive.mint,
      walletPk
    );
    const withdrawObs = await this.liquidator.buildObservationMetas(
      mergeUniquePubkeys(liquidatorBankKeys, [assetBank.address])
    );
    ixs.push(
      this.liquidator.buildWithdrawIx({
        bank: assetBank,
        amount: assetAmount,
        destinationAta: collateralAta,
        observationAccounts: withdrawObs,
      })
    );

    // 4. Jupiter swap (collateral → debt token) — required unless same mint
    if (!collateralToReceive.mint.equals(debtToRepay.mint)) {
      const swapResult = await this.liquidator.buildJupiterSwapIxs(
        collateralToReceive.mint,
        debtToRepay.mint,
        assetRawBn.toFixed(0),
        DEFAULT_SLIPPAGE_BPS,
        { maxAccounts: 15, onlyDirectRoutes: true }
      );
      ixs.push(...swapResult.instructions);
      altAddresses = swapResult.altAddresses;
      log.info(
        `Jupiter swap attached: ${collateralToReceive.symbol} → ${debtToRepay.symbol} (${altAddresses.length} ALTs)`
      );
    } else {
      log.info("Collateral = debt token — no swap needed");
    }

    // 5. Repay debt
    const debtAta = getAssociatedTokenAddressSync(debtToRepay.mint, walletPk);
    const repayObs = await this.liquidator.buildObservationMetas(
      mergeUniquePubkeys(liquidatorBankKeys, [liabBank.address])
    );
    ixs.push(
      this.buildRepayIx({
        bank: liabBank,
        amount: repayAmount,
        sourceAta: debtAta,
        observationAccounts: repayObs,
      })
    );

    // 6. EndFlashloan
    ixs.push(this.buildEndFlashloanIx(account, walletPk, endFlashloanObs));

    // ── Patch StartFlashloan end_index ──
    const endIndex = BigInt(ixOffset + ixs.length - 1);
    startIx.data.writeBigUInt64LE(endIndex, 8);

    log.info(
      `Flash loan TX built: ${ixs.length} IXs, end_index=${endIndex}, ${altAddresses.length} ALTs`
    );
    return { instructions: ixs, altAddresses };
  }

  /**
   * Build a cross-protocol flash loan that wraps an external liquidation
   * (Kamino/Solend) inside a MarginFi flash loan:
   *   1. StartFlashloan
   *   2. Withdraw debt token from MarginFi → wallet ATA
   *   3. External liquidation IXs (consumes debt, produces collateral)
   *   4. Jupiter swap (collateral → debt token, if different)
   *   5. Repay debt token → MarginFi
   *   6. EndFlashloan
   */
  async buildCrossProtocolFlashLoan(params: {
    debtMint: PublicKey;
    debtAmount: BigNumber;
    debtDecimals: number;
    debtSymbol: string;
    collateralMint: PublicKey;
    collateralAmount: BigNumber;
    collateralDecimals: number;
    collateralSymbol: string;
    externalLiquidationIxs: TransactionInstruction[];
    ixOffset?: number;
  }): Promise<{ instructions: TransactionInstruction[]; altAddresses: string[] }> {
    const {
      debtMint,
      debtAmount,
      debtDecimals,
      debtSymbol,
      collateralMint,
      collateralAmount,
      collateralDecimals,
      collateralSymbol,
      externalLiquidationIxs,
      ixOffset = 2,
    } = params;

    const account = this.liquidator.liquidatorAccountKey;
    if (!account) {
      throw new Error("No liquidator MarginFi account configured");
    }

    log.info(
      `Building cross-protocol flash loan: withdraw ${debtAmount.toFixed(4)} ${debtSymbol} → ` +
        `external liquidation → swap ${collateralSymbol}→${debtSymbol} → repay`
    );

    const debtBank = await this.liquidator.resolveBankForMint(debtMint);
    if (!debtBank) {
      throw new Error(
        `MarginFi bank not found for debt mint ${debtMint.toBase58().slice(0, 8)}...`
      );
    }

    const debtRawBn = debtAmount
      .times(new BigNumber(10).pow(debtDecimals))
      .times(1.005)
      .integerValue(BigNumber.ROUND_UP);
    if (debtRawBn.lte(0)) {
      throw new Error(
        `Debt amount must be > 0 (raw=${debtRawBn.toFixed(0)}, human=${debtAmount.toFixed(8)})`
      );
    }
    const debtRawAmount = BigInt(debtRawBn.toFixed(0));

    const collateralRawBn = collateralAmount
      .times(new BigNumber(10).pow(collateralDecimals))
      .integerValue(BigNumber.ROUND_DOWN);

    log.info(
      `Debt: ${debtAmount.toFixed(6)} ${debtSymbol} → ${debtRawBn.toFixed(0)} raw (+0.5% buffer) | ` +
        `Collateral: ${collateralAmount.toFixed(6)} ${collateralSymbol} → ${collateralRawBn.toFixed(0)} raw`
    );

    // Only include the debt bank in observation accounts to minimize TX size.
    // Cross-protocol flash loans only touch one bank (borrow + repay same token).
    const debtBankOnly = [debtBank.address];
    const obsAccounts = await this.liquidator.buildObservationMetas(debtBankOnly);

    const ixs: TransactionInstruction[] = [];
    const walletPk = this.liquidator.walletKeypair.publicKey;
    let altAddresses: string[] = [];

    // 1. StartFlashloan (placeholder end_index, patched below)
    const startIx = this.buildStartFlashloanIx(account, walletPk, 0);
    ixs.push(startIx);

    // 2. Borrow debt token to wallet ATA (not withdraw — account has no deposit)
    const debtAta = getAssociatedTokenAddressSync(debtMint, walletPk);
    ixs.push(
      this.liquidator.buildBorrowIx({
        bank: debtBank,
        amount: debtRawAmount,
        destinationAta: debtAta,
        observationAccounts: obsAccounts,
      })
    );

    // 3. External liquidation instructions (Kamino/Solend)
    ixs.push(...externalLiquidationIxs);

    // 4. Jupiter swap (collateral → debt token) if they differ
    if (!collateralMint.equals(debtMint)) {
      const swapResult = await this.liquidator.buildJupiterSwapIxs(
        collateralMint,
        debtMint,
        collateralRawBn.toFixed(0),
        DEFAULT_SLIPPAGE_BPS,
        { maxAccounts: 20, onlyDirectRoutes: true }
      );
      ixs.push(...swapResult.instructions);
      altAddresses = swapResult.altAddresses;
      log.info(
        `Jupiter swap attached: ${collateralSymbol} → ${debtSymbol} (${altAddresses.length} ALTs)`
      );
    } else {
      log.info("Collateral = debt token — no swap needed");
    }

    // 5. Repay debt
    ixs.push(
      this.buildRepayIx({
        bank: debtBank,
        amount: debtRawAmount,
        sourceAta: debtAta,
        observationAccounts: obsAccounts,
      })
    );

    // 6. EndFlashloan
    ixs.push(this.buildEndFlashloanIx(account, walletPk, obsAccounts));

    // Patch StartFlashloan end_index
    const endIndex = BigInt(ixOffset + ixs.length - 1);
    startIx.data.writeBigUInt64LE(endIndex, 8);

    log.info(
      `Cross-protocol flash loan TX built: ${ixs.length} IXs, end_index=${endIndex}`
    );
    return { instructions: ixs, altAddresses };
  }

  // ── Flash-loan-specific instruction builders ──

  private buildStartFlashloanIx(
    marginfiAccount: PublicKey,
    signer: PublicKey,
    endIndex: number
  ): TransactionInstruction {
    const data = Buffer.alloc(16);
    IX_START_FLASHLOAN.copy(data, 0);
    data.writeBigUInt64LE(BigInt(endIndex), 8);

    return new TransactionInstruction({
      programId: MARGINFI_PROGRAM_ID,
      keys: [
        { pubkey: marginfiAccount, isSigner: false, isWritable: true },
        { pubkey: signer, isSigner: true, isWritable: false },
        { pubkey: SYSVAR_INSTRUCTIONS_PUBKEY, isSigner: false, isWritable: false },
      ],
      data,
    });
  }

  private buildEndFlashloanIx(
    marginfiAccount: PublicKey,
    signer: PublicKey,
    obsAccounts: AccountMeta[]
  ): TransactionInstruction {
    const data = Buffer.alloc(8);
    IX_END_FLASHLOAN.copy(data, 0);

    return new TransactionInstruction({
      programId: MARGINFI_PROGRAM_ID,
      keys: [
        { pubkey: marginfiAccount, isSigner: false, isWritable: true },
        { pubkey: signer, isSigner: true, isWritable: false },
        ...obsAccounts,
      ],
      data,
    });
  }

  /**
   * Build `lending_account_repay` — returns borrowed tokens from wallet to bank vault.
   * Accounts mirror `lending_account_deposit` (tokens flow wallet → bank vault).
   */
  private buildRepayIx(params: {
    bank: BankMeta;
    amount: bigint;
    sourceAta: PublicKey;
    observationAccounts: AccountMeta[];
  }): TransactionInstruction {
    const { bank, amount, sourceAta, observationAccounts } = params;

    const data = Buffer.alloc(16);
    IX_REPAY.copy(data, 0);
    data.writeBigUInt64LE(amount, 8);

    const keys: AccountMeta[] = [
      {
        pubkey: this.liquidator.group,
        isSigner: false,
        isWritable: false,
      },
      {
        pubkey: this.liquidator.liquidatorAccountKey!,
        isSigner: false,
        isWritable: true,
      },
      {
        pubkey: this.liquidator.walletKeypair.publicKey,
        isSigner: true,
        isWritable: false,
      },
      { pubkey: bank.address, isSigner: false, isWritable: true },
      { pubkey: sourceAta, isSigner: false, isWritable: true },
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
}

// ── Helpers ──

function mergeUniquePubkeys(...arrays: PublicKey[][]): PublicKey[] {
  const seen = new Set<string>();
  const result: PublicKey[] = [];
  for (const arr of arrays) {
    for (const pk of arr) {
      const key = pk.toBase58();
      if (!seen.has(key)) {
        seen.add(key);
        result.push(pk);
      }
    }
  }
  return result;
}
