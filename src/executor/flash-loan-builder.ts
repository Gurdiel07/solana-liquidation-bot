import {
  PublicKey,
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
  ): Promise<TransactionInstruction[]> {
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
      const swapIxs = await this.liquidator.buildJupiterSwapIxs(
        collateralToReceive.mint,
        debtToRepay.mint,
        assetRawBn.toFixed(0),
        DEFAULT_SLIPPAGE_BPS
      );
      ixs.push(...swapIxs);
      log.info(
        `Jupiter swap attached: ${collateralToReceive.symbol} → ${debtToRepay.symbol}`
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
      `Flash loan TX built: ${ixs.length} IXs, end_index=${endIndex}`
    );
    return ixs;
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
