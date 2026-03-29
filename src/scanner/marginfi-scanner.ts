import { Connection, PublicKey, GetProgramAccountsFilter } from "@solana/web3.js";
import BigNumber from "bignumber.js";
import { Position, Protocol, AssetAmount } from "../types";
import { PROTOCOL_CONFIGS, TOKEN_MINTS, TOKEN_DECIMALS } from "../config/constants";
import { IProtocolScanner } from "./protocol-scanner";
import { createModuleLogger } from "../utils/logger";
import { getTokenPriceUsd } from "../utils/price-feed";

const log = createModuleLogger("MARGINFI");

/**
 * MarginFi account layout offsets.
 * MarginFi v2 uses "marginfi accounts" that store lending/borrowing state.
 * The account data layout is defined by the program's IDL.
 *
 * NOTE: These offsets may change with protocol upgrades.
 * Verify against the latest MarginFi IDL at:
 * https://github.com/mrgnlabs/marginfi-v2
 */
const MARGINFI_ACCOUNT_SIZE = 3272;

// Discriminator for MarginFi lending accounts
const MARGINFI_ACCOUNT_DISCRIMINATOR = Buffer.from([
  67, 178, 130, 109, 126, 114, 28, 42,
]);

interface BankInfo {
  mint: PublicKey;
  symbol: string;
  decimals: number;
}

export class MarginFiScanner implements IProtocolScanner {
  readonly protocol = Protocol.MARGINFI;
  private programId: PublicKey;
  private bankMintCache = new Map<string, BankInfo>();

  constructor() {
    this.programId = PROTOCOL_CONFIGS[Protocol.MARGINFI].programId;
  }

  async fetchAllPositions(connection: Connection): Promise<Position[]> {
    log.info("Fetching MarginFi accounts...");
    const start = Date.now();

    const filters: GetProgramAccountsFilter[] = [
      { dataSize: MARGINFI_ACCOUNT_SIZE },
      {
        memcmp: {
          offset: 0,
          bytes: MARGINFI_ACCOUNT_DISCRIMINATOR.toString("base64"),
          encoding: "base64",
        },
      },
    ];

    try {
      const accounts = await connection.getProgramAccounts(this.programId, {
        filters,
        dataSlice: { offset: 0, length: MARGINFI_ACCOUNT_SIZE },
      });

      log.info(
        `MarginFi fetch took ${Date.now() - start}ms — ${accounts.length} accounts`
      );

      const positions: Position[] = [];

      for (const { pubkey, account } of accounts) {
        try {
          const position = this.parseMarginFiAccount(pubkey, account.data);
          if (position) {
            positions.push(position);
          }
        } catch {
          // Skip malformed accounts silently
        }
      }

      // Resolve bank pubkeys → real token mints
      const bankKeys = new Set<string>();
      for (const pos of positions) {
        for (const a of [...pos.collateral, ...pos.debt]) {
          bankKeys.add(a.mint.toBase58());
        }
      }
      await this.resolveBankMints(connection, [...bankKeys]);

      // Enrich every position with live Pyth prices
      for (const pos of positions) {
        await this.enrichPositionWithPrices(pos);
      }

      const enriched = positions.filter((p) => p.totalDebtUsd.gt(0));
      log.info(`Parsed ${enriched.length} active positions with debt`);
      return enriched;
    } catch (err) {
      log.error(`Failed to fetch MarginFi accounts: ${err}`);
      return [];
    }
  }

  async fetchLiquidatablePositions(
    connection: Connection,
    maxHealthFactor: number
  ): Promise<Position[]> {
    const MAX_ACCOUNTS_TO_PROCESS = 500;

    log.info("Fetching raw MarginFi accounts for liquidation scan...");
    const start = Date.now();

    const filters: GetProgramAccountsFilter[] = [
      { dataSize: MARGINFI_ACCOUNT_SIZE },
      {
        memcmp: {
          offset: 0,
          bytes: MARGINFI_ACCOUNT_DISCRIMINATOR.toString("base64"),
          encoding: "base64",
        },
      },
    ];

    let accounts: Awaited<ReturnType<Connection["getProgramAccounts"]>>;
    try {
      accounts = await connection.getProgramAccounts(this.programId, {
        filters,
        dataSlice: { offset: 0, length: MARGINFI_ACCOUNT_SIZE },
      });
    } catch (err) {
      log.error(`Failed to fetch MarginFi accounts: ${err}`);
      return [];
    }

    log.info(
      `MarginFi fetch took ${Date.now() - start}ms — ${accounts.length} accounts total`
    );

    if (accounts.length > MAX_ACCOUNTS_TO_PROCESS) {
      log.warn(
        `Too many accounts (${accounts.length}). Processing first ${MAX_ACCOUNTS_TO_PROCESS}, skipping ${accounts.length - MAX_ACCOUNTS_TO_PROCESS}.`
      );
      accounts = accounts.slice(0, MAX_ACCOUNTS_TO_PROCESS);
    }

    const positions: Position[] = [];
    for (const { pubkey, account } of accounts) {
      try {
        const position = this.parseMarginFiAccount(pubkey, account.data);
        if (position) positions.push(position);
      } catch {
        // Skip malformed accounts
      }
    }

    const bankKeys = new Set<string>();
    for (const pos of positions) {
      for (const a of [...pos.collateral, ...pos.debt]) {
        bankKeys.add(a.mint.toBase58());
      }
    }
    await this.resolveBankMints(connection, [...bankKeys]);

    for (const pos of positions) {
      await this.enrichPositionWithPrices(pos);
    }

    const threshold = new BigNumber(maxHealthFactor);
    const liquidatable = positions
      .filter((p) => p.totalDebtUsd.gt(0))
      .filter((p) => p.healthFactor.lte(threshold));

    log.info(
      `Found ${liquidatable.length} liquidatable positions (of ${positions.length} parsed) in ${Date.now() - start}ms`
    );
    return liquidatable;
  }

  /**
   * Parse raw account data into a Position.
   *
   * MarginFi v2 account layout (simplified):
   * [0..8]    - discriminator
   * [8..16]   - group pubkey (offset into lending group)
   * [40..72]  - authority (owner wallet)
   * [72..]    - balance entries (lending positions per bank)
   *
   * Each balance entry contains:
   * - asset_shares (deposited collateral, in shares)
   * - liability_shares (borrowed amount, in shares)
   *
   * To get real values, shares must be multiplied by the bank's
   * share-to-asset conversion rate (fetched separately).
   *
   * For the MVP, we do a simplified parse to identify accounts
   * with non-zero liabilities. Full share conversion requires
   * fetching bank state accounts.
   */
  private parseMarginFiAccount(
    pubkey: PublicKey,
    data: Buffer
  ): Position | null {
    if (data.length < 72) return null;

    const owner = new PublicKey(data.subarray(40, 72));

    // Parse balance entries starting at offset 72
    // Each lending balance entry is 152 bytes in MarginFi v2
    const BALANCE_ENTRY_SIZE = 152;
    const BALANCE_START = 72;
    const numBalances = Math.floor(
      (data.length - BALANCE_START) / BALANCE_ENTRY_SIZE
    );

    let hasDebt = false;
    const collateral: AssetAmount[] = [];
    const debt: AssetAmount[] = [];

    for (let i = 0; i < numBalances && i < 16; i++) {
      const offset = BALANCE_START + i * BALANCE_ENTRY_SIZE;

      // Check if balance entry is active (non-zero bank pubkey)
      const bankKey = data.subarray(offset + 8, offset + 40);
      const isActive = !bankKey.every((b) => b === 0);
      if (!isActive) continue;

      // Read asset shares (collateral) - u64 at offset+40 within entry
      const assetSharesLow = data.readBigUInt64LE(offset + 40);
      // Read liability shares (debt) - u64 at offset+56 within entry
      const liabilitySharesLow = data.readBigUInt64LE(offset + 56);

      if (liabilitySharesLow > 0n) {
        hasDebt = true;
        debt.push({
          mint: new PublicKey(bankKey),
          symbol: "UNKNOWN",
          amount: new BigNumber(liabilitySharesLow.toString()),
          decimals: 6,
          priceUsd: new BigNumber(0),
          valueUsd: new BigNumber(0),
        });
      }

      if (assetSharesLow > 0n) {
        collateral.push({
          mint: new PublicKey(bankKey),
          symbol: "UNKNOWN",
          amount: new BigNumber(assetSharesLow.toString()),
          decimals: 6,
          priceUsd: new BigNumber(0),
          valueUsd: new BigNumber(0),
        });
      }
    }

    if (!hasDebt) return null;

    return {
      id: `marginfi-${pubkey.toBase58()}`,
      protocol: Protocol.MARGINFI,
      owner,
      accountAddress: pubkey,
      collateral,
      debt,
      healthFactor: new BigNumber(0),
      totalCollateralUsd: new BigNumber(0),
      totalDebtUsd: new BigNumber(0),
      lastUpdated: Date.now(),
    };
  }

  /**
   * Fetch MarginFi bank accounts to extract the real token mint.
   * Bank layout: [0..8] discriminator, [8..40] group, [40..72] mint.
   */
  private async resolveBankMints(
    connection: Connection,
    bankKeys: string[]
  ): Promise<void> {
    const uncached = bankKeys.filter((k) => !this.bankMintCache.has(k));
    if (uncached.length === 0) return;

    const BATCH_SIZE = 100;
    for (let i = 0; i < uncached.length; i += BATCH_SIZE) {
      const batch = uncached.slice(i, i + BATCH_SIZE);
      const pubkeys = batch.map((k) => new PublicKey(k));

      let accounts;
      try {
        accounts = await connection.getMultipleAccountsInfo(pubkeys);
      } catch (err) {
        log.error(`Failed to fetch bank accounts: ${err}`);
        continue;
      }

      for (let j = 0; j < batch.length; j++) {
        const acc = accounts[j];
        if (!acc || acc.data.length < 72) continue;

        const mint = new PublicKey(acc.data.subarray(40, 72));
        const mintStr = mint.toBase58();

        let symbol = "UNKNOWN";
        let decimals = 6;
        for (const [sym, tokenMint] of Object.entries(TOKEN_MINTS)) {
          if (tokenMint.toBase58() === mintStr) {
            symbol = sym;
            decimals = TOKEN_DECIMALS[sym] ?? 6;
            break;
          }
        }

        this.bankMintCache.set(batch[j], { mint, symbol, decimals });
      }
    }

    log.debug(
      `Bank mint cache: ${this.bankMintCache.size} banks resolved`
    );
  }

  /**
   * Replace bank-key placeholders with real mints and set USD values
   * from live Pyth prices. Shares are treated as token amounts for MVP
   * (proper share→asset conversion requires bank exchange rates).
   */
  private async enrichPositionWithPrices(position: Position): Promise<void> {
    for (const asset of [...position.collateral, ...position.debt]) {
      const bankInfo = this.bankMintCache.get(asset.mint.toBase58());
      if (bankInfo) {
        asset.mint = bankInfo.mint;
        asset.symbol = bankInfo.symbol;
        asset.decimals = bankInfo.decimals;
      }

      asset.priceUsd = await getTokenPriceUsd(asset.mint);
      asset.valueUsd = asset.amount
        .times(asset.priceUsd)
        .div(new BigNumber(10).pow(asset.decimals));
    }

    position.totalCollateralUsd = position.collateral.reduce(
      (sum, c) => sum.plus(c.valueUsd),
      new BigNumber(0)
    );
    position.totalDebtUsd = position.debt.reduce(
      (sum, d) => sum.plus(d.valueUsd),
      new BigNumber(0)
    );

    if (position.totalDebtUsd.gt(0)) {
      position.healthFactor = position.totalCollateralUsd.div(
        position.totalDebtUsd
      );
    }
  }
}
