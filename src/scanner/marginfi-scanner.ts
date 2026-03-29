import { Connection, PublicKey, Keypair } from "@solana/web3.js";
import {
  MarginfiClient,
  MarginfiAccountWrapper,
  getConfig,
  MarginRequirementType,
  MARGINFI_IDL,
} from "@mrgnlabs/marginfi-client-v2";
import { NodeWallet } from "@mrgnlabs/mrgn-common";
import BigNumber from "bignumber.js";
import { Position, Protocol, AssetAmount } from "../types";
import { TOKEN_MINTS } from "../config/constants";
import { IProtocolScanner } from "./protocol-scanner";
import { createModuleLogger } from "../utils/logger";

const log = createModuleLogger("MARGINFI");

const MAX_ACCOUNTS = 500;
const BATCH_SIZE = 100;

export class MarginFiScanner implements IProtocolScanner {
  readonly protocol = Protocol.MARGINFI;
  private client: MarginfiClient | null = null;

  async fetchAllPositions(connection: Connection): Promise<Position[]> {
    return this.scanPositions(connection, Infinity);
  }

  async fetchLiquidatablePositions(
    connection: Connection,
    maxHealthFactor: number
  ): Promise<Position[]> {
    return this.scanPositions(connection, maxHealthFactor);
  }

  private async ensureClient(connection: Connection): Promise<MarginfiClient> {
    if (this.client) return this.client;

    log.info("Initializing MarginFi SDK client...");
    const start = Date.now();
    const config = getConfig("production");
    // Cast through `any` to bridge @solana/web3.js version mismatch
    // between our project and the SDK's bundled dependency.
    const wallet = new NodeWallet(Keypair.generate() as any) as any;

    this.client = await MarginfiClient.fetch(
      config,
      wallet,
      connection as any,
      { readOnly: true }
    );

    log.info(`MarginFi SDK client ready (${Date.now() - start}ms)`);
    return this.client;
  }

  private async scanPositions(
    connection: Connection,
    maxHealthFactor: number
  ): Promise<Position[]> {
    const start = Date.now();

    try {
      const client = await this.ensureClient(connection);

      log.info("Fetching MarginFi account addresses...");
      let addresses: PublicKey[];
      try {
        addresses = await client.getAllMarginfiAccountAddresses();
      } catch (err) {
        log.error(`Failed to fetch account addresses: ${err}`);
        return [];
      }

      log.info(
        `Found ${addresses.length} accounts (${Date.now() - start}ms)`
      );

      if (addresses.length > MAX_ACCOUNTS) {
        log.warn(
          `Processing first ${MAX_ACCOUNTS} of ${addresses.length} accounts`
        );
        addresses = addresses.slice(0, MAX_ACCOUNTS);
      }

      const positions: Position[] = [];

      for (let i = 0; i < addresses.length; i += BATCH_SIZE) {
        const batch = addresses.slice(i, i + BATCH_SIZE);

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
            const mfiAccount = MarginfiAccountWrapper.fromAccountDataRaw(
              batch[j] as any,
              client,
              info.data,
              MARGINFI_IDL
            );
            const position = this.toPosition(mfiAccount, client);
            if (position) positions.push(position);
          } catch {
            // Skip malformed / incompatible accounts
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
   * Convert a MarginFi SDK account wrapper into our Position type.
   * Uses the SDK's share→asset conversion and oracle prices for
   * accurate USD values — no manual offset parsing needed.
   */
  private toPosition(
    mfiAccount: MarginfiAccountWrapper,
    client: MarginfiClient
  ): Position | null {
    const collateral: AssetAmount[] = [];
    const debt: AssetAmount[] = [];
    let totalCollateralUsd = new BigNumber(0);
    let totalDebtUsd = new BigNumber(0);

    for (const balance of mfiAccount.activeBalances) {
      const bank = client.getBankByPk(balance.bankPk);
      if (!bank) continue;

      const oraclePrice = client.getOraclePriceByBank(bank.address);
      if (!oraclePrice) continue;

      const { assets: assetUsd, liabilities: liabUsd } =
        balance.computeUsdValue(
          bank,
          oraclePrice,
          MarginRequirementType.Equity
        );
      const { assets: assetQty, liabilities: liabQty } =
        balance.computeQuantityUi(bank);

      const symbol =
        bank.tokenSymbol || this.mintToSymbol(bank.mint) || "UNKNOWN";

      if (assetQty.gt(0)) {
        collateral.push({
          mint: bank.mint,
          symbol,
          amount: assetQty,
          decimals: bank.mintDecimals,
          priceUsd: assetUsd.div(assetQty),
          valueUsd: assetUsd,
        });
        totalCollateralUsd = totalCollateralUsd.plus(assetUsd);
      }

      if (liabQty.gt(0)) {
        debt.push({
          mint: bank.mint,
          symbol,
          amount: liabQty,
          decimals: bank.mintDecimals,
          priceUsd: liabUsd.div(liabQty),
          valueUsd: liabUsd,
        });
        totalDebtUsd = totalDebtUsd.plus(liabUsd);
      }
    }

    if (debt.length === 0) return null;

    const healthFactor = totalDebtUsd.gt(0)
      ? totalCollateralUsd.div(totalDebtUsd)
      : new BigNumber(999);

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

  private mintToSymbol(mint: PublicKey): string | null {
    const mintStr = mint.toBase58();
    for (const [sym, addr] of Object.entries(TOKEN_MINTS)) {
      if (addr.toBase58() === mintStr) return sym;
    }
    return null;
  }
}
