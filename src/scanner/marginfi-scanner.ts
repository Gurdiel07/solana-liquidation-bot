import { Connection, PublicKey, Keypair } from "@solana/web3.js";
import {
  Bank,
  MarginfiAccount,
  getConfig,
  MARGINFI_IDL,
} from "@mrgnlabs/marginfi-client-v2";
import { BorshCoder } from "@coral-xyz/anchor";
import BigNumber from "bignumber.js";
import { createHash } from "crypto";
import { Position, Protocol, AssetAmount } from "../types";
import { TOKEN_MINTS } from "../config/constants";
import { IProtocolScanner } from "./protocol-scanner";
import { createModuleLogger } from "../utils/logger";
import { getTokenPriceUsd } from "../utils/price-feed";

const log = createModuleLogger("MARGINFI");

const MAX_ACCOUNTS = 8000;
const BATCH_SIZE = 100;

const RAW_BALANCE_START = 72;
const RAW_BALANCE_STRIDE = 152;
const RAW_BANK_KEY_OFF = 8;
const RAW_MAX_BALANCES = 16;

const MARGINFI_CONFIG = getConfig("production");
const PROGRAM_ID = MARGINFI_CONFIG.programId;
const GROUP_PK = MARGINFI_CONFIG.groupPk;
const CODER = new BorshCoder(MARGINFI_IDL);

const BANK_DISCRIMINATOR = createHash("sha256")
  .update("account:Bank")
  .digest()
  .subarray(0, 8);

const ACCOUNT_DISCRIMINATOR = createHash("sha256")
  .update("account:MarginfiAccount")
  .digest()
  .subarray(0, 8);

/**
 * Convert Anchor-decoded snake_case fields to camelCase
 * so they match the SDK's expected BankRaw / MarginfiAccountRaw shapes.
 */
function snakeToCamel(obj: unknown): any {
  if (obj === null || obj === undefined || typeof obj !== "object") return obj;
  if (Array.isArray(obj)) return obj.map(snakeToCamel);
  if (obj instanceof PublicKey) return obj;
  if (Buffer.isBuffer(obj)) return obj;
  const ctor = (obj as any).constructor;
  if (ctor && ctor.name === "BN") return obj;

  const result: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(obj)) {
    const camel = key.replace(/_([a-z0-9])/g, (_, c: string) =>
      c.toUpperCase()
    );
    result[camel] = snakeToCamel(val);
  }
  return result;
}

export class MarginFiScanner implements IProtocolScanner {
  readonly protocol = Protocol.MARGINFI;
  private bankMap = new Map<string, Bank>();
  private banksLoaded = false;
  private cachedPubkeys: PublicKey[] = [];
  private lastKeyFetchAt = 0;
  private static KEY_CACHE_TTL_MS = 300_000;

  async fetchAllPositions(connection: Connection): Promise<Position[]> {
    return this.scanPositions(connection, Infinity);
  }

  async fetchLiquidatablePositions(
    connection: Connection,
    maxHealthFactor: number
  ): Promise<Position[]> {
    return this.scanPositions(connection, maxHealthFactor);
  }

  private async loadBanks(connection: Connection): Promise<void> {
    if (this.banksLoaded) return;

    log.info("Loading MarginFi bank data...");
    const start = Date.now();

    const bankStubs = await connection.getProgramAccounts(PROGRAM_ID, {
      filters: [
        {
          memcmp: {
            offset: 0,
            bytes: BANK_DISCRIMINATOR.toString("base64"),
            encoding: "base64",
          },
        },
      ],
      dataSlice: { offset: 0, length: 0 },
    });

    const bankPks = bankStubs.map((s) => s.pubkey);
    log.info(`Found ${bankPks.length} bank accounts`);

    for (let i = 0; i < bankPks.length; i += BATCH_SIZE) {
      const batch = bankPks.slice(i, i + BATCH_SIZE);
      let infos;
      try {
        infos = await connection.getMultipleAccountsInfo(batch);
      } catch (err) {
        log.error(`Bank batch fetch failed at offset ${i}: ${err}`);
        continue;
      }

      for (let j = 0; j < batch.length; j++) {
        const info = infos[j];
        if (!info) continue;
        try {
          const rawSnake = CODER.accounts.decode("Bank", info.data);
          const rawCamel = snakeToCamel(rawSnake);

          if (!rawCamel.group?.equals(GROUP_PK)) continue;

          const bank = Bank.fromAccountParsed(batch[j], rawCamel);
          this.bankMap.set(batch[j].toBase58(), bank);
        } catch {
          // skip malformed banks
        }
      }
    }

    this.banksLoaded = true;
    log.info(
      `Loaded ${this.bankMap.size} banks for group ${GROUP_PK.toBase58().slice(0, 8)}... (${Date.now() - start}ms)`
    );
  }

  private async scanPositions(
    connection: Connection,
    maxHealthFactor: number
  ): Promise<Position[]> {
    const start = Date.now();

    try {
      await this.loadBanks(connection);

      const now = Date.now();
      if (this.cachedPubkeys.length === 0 || now - this.lastKeyFetchAt >= MarginFiScanner.KEY_CACHE_TTL_MS) {
        log.info("Fetching MarginFi account keys...");
        const stubs = await connection.getProgramAccounts(PROGRAM_ID, {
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
                bytes: GROUP_PK.toBase58(),
              },
            },
          ],
          dataSlice: { offset: 0, length: 0 },
        });

        this.cachedPubkeys = stubs.map((s) => s.pubkey);
        this.lastKeyFetchAt = Date.now();
        log.info(`Key cache refreshed: ${this.cachedPubkeys.length} accounts (${Date.now() - start}ms)`);
      } else {
        log.info(`Using cached keys: ${this.cachedPubkeys.length} accounts`);
      }

      let pubkeys = [...this.cachedPubkeys];

      if (pubkeys.length > MAX_ACCOUNTS) {
        // Random-offset sampling: pick a random starting point so that each
        // scan covers a different slice of the full account list. After
        // ~(total / MAX_ACCOUNTS) scans we will have seen every account at
        // least once without always hitting the same first 500.
        const maxOffset = pubkeys.length - MAX_ACCOUNTS;
        const offset = Math.floor(Math.random() * (maxOffset + 1));
        log.info(
          `Sampling ${MAX_ACCOUNTS} of ${pubkeys.length} accounts (random offset ${offset})`
        );
        pubkeys = pubkeys.slice(offset, offset + MAX_ACCOUNTS);
      }

      const positions: Position[] = [];

      for (let i = 0; i < pubkeys.length; i += BATCH_SIZE) {
        const batch = pubkeys.slice(i, i + BATCH_SIZE);

        let infos;
        try {
          infos = await connection.getMultipleAccountsInfo(batch);
        } catch (err) {
          log.error(`Batch fetch failed at offset ${i}: ${err}`);
          continue;
        }

        for (let j = 0; j < batch.length; j++) {
          const info = infos[j];
          if (!info) continue;

          try {
            if (this.hasDeprecatedBankRefs(info.data)) continue;

            const rawSnake = CODER.accounts.decode(
              "MarginfiAccount",
              info.data
            );
            const rawCamel = snakeToCamel(rawSnake);
            const mfiAccount = MarginfiAccount.fromAccountParsed(
              batch[j],
              rawCamel
            );

            const position = await this.toPosition(mfiAccount);
            if (position) positions.push(position);
          } catch {
            // skip malformed accounts
          }
        }
      }

      log.info(`Parsed ${positions.length} positions with debt`);

      if (!Number.isFinite(maxHealthFactor)) return positions;

      const threshold = new BigNumber(maxHealthFactor);
      const results = positions.filter((p) => p.healthFactor.lte(threshold));

      log.info(
        `${results.length} liquidatable (HF ≤ ${maxHealthFactor}) out of ${positions.length} — ${Date.now() - start}ms`
      );
      return results;
    } catch (err) {
      log.error(`MarginFi scan failed: ${err}`);
      return [];
    }
  }

  /**
   * Convert a deserialized MarginFi account into our Position type.
   * Uses the SDK's share→asset conversion and our Pyth price feed for
   * accurate USD values.
   */
  private async toPosition(
    mfiAccount: MarginfiAccount
  ): Promise<Position | null> {
    const collateral: AssetAmount[] = [];
    const debt: AssetAmount[] = [];
    let totalCollateralUsd = new BigNumber(0);
    let totalDebtUsd = new BigNumber(0);
    let weightedCollateralUsd = new BigNumber(0);
    let weightedDebtUsd = new BigNumber(0);

    let hasUnknownBanks = false;
    for (const balance of mfiAccount.activeBalances) {
      const bank = this.bankMap.get(balance.bankPk.toBase58());
      if (!bank) {
        hasUnknownBanks = true;
        continue;
      }

      const { assets: assetQty, liabilities: liabQty } =
        balance.computeQuantityUi(bank);

      const priceUsd = await getTokenPriceUsd(bank.mint);
      const symbol = this.mintToSymbol(bank.mint) || "UNKNOWN";

      if (assetQty.gt(0)) {
        const valueUsd = assetQty.times(priceUsd);
        collateral.push({
          mint: bank.mint,
          symbol,
          amount: assetQty,
          decimals: bank.mintDecimals,
          priceUsd,
          valueUsd,
        });
        totalCollateralUsd = totalCollateralUsd.plus(valueUsd);

        try {
          const aw = bank.config.assetWeightMaint;
          weightedCollateralUsd = weightedCollateralUsd.plus(
            valueUsd.times(aw && aw.gt(0) ? aw : 1)
          );
        } catch {
          weightedCollateralUsd = weightedCollateralUsd.plus(valueUsd);
        }
      }

      if (liabQty.gt(0)) {
        const valueUsd = liabQty.times(priceUsd);
        debt.push({
          mint: bank.mint,
          symbol,
          amount: liabQty,
          decimals: bank.mintDecimals,
          priceUsd,
          valueUsd,
        });
        totalDebtUsd = totalDebtUsd.plus(valueUsd);

        try {
          const lw = bank.config.liabilityWeightMaint;
          weightedDebtUsd = weightedDebtUsd.plus(
            valueUsd.times(lw && lw.gt(0) ? lw : 1)
          );
        } catch {
          weightedDebtUsd = weightedDebtUsd.plus(valueUsd);
        }
      }
    }

    if (debt.length === 0) return null;
    if (hasUnknownBanks) return null;

    const healthFactor = weightedDebtUsd.gt(0)
      ? weightedCollateralUsd.div(weightedDebtUsd)
      : new BigNumber(999);

    if (log.isDebugEnabled()) {
      const rawHf = totalDebtUsd.gt(0)
        ? totalCollateralUsd.div(totalDebtUsd).toFixed(4)
        : "inf";
      log.debug(
        `[position] ${mfiAccount.address.toBase58().slice(0, 8)}... rawHF=${rawHf} maintHF=${healthFactor.toFixed(4)}`
      );
      for (const a of collateral) {
        log.debug(
          `  [collateral] ${a.symbol} | mint=${a.mint.toBase58()} | qty=${a.amount.toFixed(6)} | price=$${a.priceUsd.toFixed(6)} | value=$${a.valueUsd.toFixed(2)}`
        );
      }
      for (const d of debt) {
        log.debug(
          `  [debt]       ${d.symbol} | mint=${d.mint.toBase58()} | qty=${d.amount.toFixed(6)} | price=$${d.priceUsd.toFixed(6)} | value=$${d.valueUsd.toFixed(2)}`
        );
      }
      log.debug(
        `  rawCol=$${totalCollateralUsd.toFixed(2)} weightCol=$${weightedCollateralUsd.toFixed(2)}  rawDebt=$${totalDebtUsd.toFixed(2)} weightDebt=$${weightedDebtUsd.toFixed(2)}`
      );
    }

    return {
      id: `marginfi-${mfiAccount.address.toBase58()}`,
      protocol: Protocol.MARGINFI,
      owner: mfiAccount.authority,
      accountAddress: mfiAccount.address,
      collateral,
      debt,
      healthFactor,
      totalCollateralUsd,
      totalDebtUsd,
      lastUpdated: Date.now(),
    };
  }

  private hasDeprecatedBankRefs(data: Buffer): boolean {
    for (let i = 0; i < RAW_MAX_BALANCES; i++) {
      const off = RAW_BALANCE_START + i * RAW_BALANCE_STRIDE + RAW_BANK_KEY_OFF;
      if (off + 32 > data.length) break;
      const slice = data.subarray(off, off + 32);
      if (slice.every((b) => b === 0)) continue;
      const key = new PublicKey(slice).toBase58();
      if (!this.bankMap.has(key)) return true;
    }
    return false;
  }

  async parseOneAccount(
    address: PublicKey,
    data: Buffer,
    connection: Connection
  ): Promise<Position | null> {
    try {
      await this.loadBanks(connection);
      if (this.hasDeprecatedBankRefs(data)) return null;
      const rawSnake = CODER.accounts.decode("MarginfiAccount", data);
      const rawCamel = snakeToCamel(rawSnake);
      const mfiAccount = MarginfiAccount.fromAccountParsed(address, rawCamel);
      return this.toPosition(mfiAccount);
    } catch {
      return null;
    }
  }

  private mintToSymbol(mint: PublicKey): string | null {
    const mintStr = mint.toBase58();
    for (const [sym, addr] of Object.entries(TOKEN_MINTS)) {
      if (addr.toBase58() === mintStr) return sym;
    }
    return null;
  }
}
