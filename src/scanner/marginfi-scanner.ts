import { Connection, PublicKey, GetProgramAccountsFilter } from "@solana/web3.js";
import BigNumber from "bignumber.js";
import { Position, Protocol, AssetAmount } from "../types";
import { PROTOCOL_CONFIGS } from "../config/constants";
import { IProtocolScanner } from "./protocol-scanner";
import { createModuleLogger } from "../utils/logger";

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

export class MarginFiScanner implements IProtocolScanner {
  readonly protocol = Protocol.MARGINFI;
  private programId: PublicKey;

  constructor() {
    this.programId = PROTOCOL_CONFIGS[Protocol.MARGINFI].programId;
  }

  async fetchAllPositions(connection: Connection): Promise<Position[]> {
    log.info("Fetching MarginFi accounts...");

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

      log.info(`Found ${accounts.length} MarginFi accounts`);

      const positions: Position[] = [];

      for (const { pubkey, account } of accounts) {
        try {
          const position = this.parseMarginFiAccount(pubkey, account.data);
          if (position && position.totalDebtUsd.gt(0)) {
            positions.push(position);
          }
        } catch {
          // Skip malformed accounts silently
        }
      }

      log.info(`Parsed ${positions.length} active positions with debt`);
      return positions;
    } catch (err) {
      log.error(`Failed to fetch MarginFi accounts: ${err}`);
      return [];
    }
  }

  async fetchLiquidatablePositions(
    connection: Connection,
    maxHealthFactor: number
  ): Promise<Position[]> {
    const allPositions = await this.fetchAllPositions(connection);
    const threshold = new BigNumber(maxHealthFactor);

    return allPositions.filter((p) => p.healthFactor.lte(threshold));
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
      healthFactor: new BigNumber(0), // computed later by analyzer
      totalCollateralUsd: new BigNumber(0),
      totalDebtUsd: new BigNumber(
        debt.reduce((sum, d) => sum.plus(d.amount), new BigNumber(0))
      ),
      lastUpdated: Date.now(),
    };
  }
}
