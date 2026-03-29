import { PublicKey } from "@solana/web3.js";
import { PriceServiceConnection } from "@pythnetwork/price-service-client";
import BigNumber from "bignumber.js";
import { TOKEN_MINTS } from "../config/constants";
import { createModuleLogger } from "./logger";

const log = createModuleLogger("PRICE_FEED");

const PYTH_HERMES_URL =
  process.env.PYTH_HERMES_URL || "https://hermes.pyth.network";
const PRICE_STALENESS_SECS = 60;
const PRICE_CACHE_TTL_MS = 10_000;

// ─── Pyth Feed IDs (hex, no 0x prefix) ───
// Verified against https://hermes.pyth.network/v2/price_feeds

const PYTH_FEED_IDS: Record<string, string> = {
  [TOKEN_MINTS.SOL.toBase58()]:
    "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d",
  [TOKEN_MINTS.USDC.toBase58()]:
    "eaa020c61cc479712813461ce153894a96a6c00b21ed0cfc2798d1f9a9e9c94a",
  [TOKEN_MINTS.USDT.toBase58()]:
    "2b89b9dc8fdf9f34709a5b106b472f0f39bb6ca9ce04b0fd7f2e971688e2e53b",
  [TOKEN_MINTS.BONK.toBase58()]:
    "72b021217ca3fe68922a19aaf990109cb9d84e9ad004b4d2025ad6f529314419",
  [TOKEN_MINTS.JTO.toBase58()]:
    "b43660a5f790c69354b0729a5ef9d50d68f1df92107540210b9cccba1f947cc2",
  [TOKEN_MINTS.MSOL.toBase58()]:
    "c2289a6a43d2ce91c6f55caec370f4acc38a2ed477f58813334c6d03749ff2a4",
  [TOKEN_MINTS.BSOL.toBase58()]:
    "89875379e70f8fbadc17aef315adf3a8d5d160b811435537e03c97e8aac97d9c",
  [TOKEN_MINTS.JITOSOL.toBase58()]:
    "67be9f519b95cf24338801051f9a808eff0a578ccb388db73b7f6fe1de019ffb",
};

const FEED_TO_MINT = new Map<string, string>();
for (const [mint, feedId] of Object.entries(PYTH_FEED_IDS)) {
  FEED_TO_MINT.set(feedId, mint);
}

// ─── Cache ───

interface CachedPrice {
  price: BigNumber;
  confidence: BigNumber;
  publishTime: number;
  cachedAt: number;
}

let connection: PriceServiceConnection | null = null;
const priceCache = new Map<string, CachedPrice>();

// ─── Public API ───

export function initPriceFeed(): void {
  connection = new PriceServiceConnection(PYTH_HERMES_URL, {
    priceFeedRequestConfig: { binary: false },
  });
  log.info(`Pyth price feed initialized (${PYTH_HERMES_URL})`);
}

/**
 * Batch-refresh all tracked token prices from Pyth Hermes.
 * Call once per scan cycle before accessing individual prices.
 */
export async function refreshAllPrices(): Promise<void> {
  if (!connection) {
    throw new Error("Price feed not initialized. Call initPriceFeed() first.");
  }

  const feedIds = Object.values(PYTH_FEED_IDS).map((id) => `0x${id}`);

  try {
    const feeds = await connection.getLatestPriceFeeds(feedIds);
    if (!feeds) return;

    const now = Date.now();
    let updated = 0;

    for (const feed of feeds) {
      const price = feed.getPriceNoOlderThan(PRICE_STALENESS_SECS);
      if (!price) continue;

      const feedId = feed.id.replace(/^0x/, "");
      const mintAddress = FEED_TO_MINT.get(feedId);
      if (!mintAddress) continue;

      const priceValue = new BigNumber(price.price).times(
        new BigNumber(10).pow(price.expo)
      );
      const confValue = new BigNumber(price.conf).times(
        new BigNumber(10).pow(price.expo)
      );

      priceCache.set(mintAddress, {
        price: priceValue,
        confidence: confValue,
        publishTime: price.publishTime,
        cachedAt: now,
      });
      updated++;
    }

    log.debug(`Refreshed ${updated}/${feedIds.length} prices from Pyth`);
  } catch (err) {
    log.error(`Failed to refresh prices: ${err}`);
  }
}

/**
 * Get the USD price for a token by its mint address.
 * Returns from cache if fresh, otherwise fetches from Pyth.
 * Returns BigNumber(0) if no feed is configured or price is unavailable.
 */
export async function getTokenPriceUsd(mint: PublicKey): Promise<BigNumber> {
  const mintStr = mint.toBase58();

  const cached = priceCache.get(mintStr);
  if (cached && Date.now() - cached.cachedAt < PRICE_CACHE_TTL_MS) {
    return cached.price;
  }

  const feedId = PYTH_FEED_IDS[mintStr];
  if (!feedId) {
    log.warn(`No Pyth feed for mint ${mintStr.slice(0, 8)}...`);
    return new BigNumber(0);
  }

  if (!connection) {
    throw new Error("Price feed not initialized. Call initPriceFeed() first.");
  }

  try {
    const feeds = await connection.getLatestPriceFeeds([`0x${feedId}`]);
    if (!feeds || feeds.length === 0) {
      return cached?.price ?? new BigNumber(0);
    }

    const price = feeds[0].getPriceNoOlderThan(PRICE_STALENESS_SECS);
    if (!price) {
      log.warn(`Stale price for ${mintStr.slice(0, 8)}...`);
      return cached?.price ?? new BigNumber(0);
    }

    const priceValue = new BigNumber(price.price).times(
      new BigNumber(10).pow(price.expo)
    );
    const confValue = new BigNumber(price.conf).times(
      new BigNumber(10).pow(price.expo)
    );

    priceCache.set(mintStr, {
      price: priceValue,
      confidence: confValue,
      publishTime: price.publishTime,
      cachedAt: Date.now(),
    });

    return priceValue;
  } catch (err) {
    log.error(`Price fetch failed for ${mintStr.slice(0, 8)}...: ${err}`);
    return cached?.price ?? new BigNumber(0);
  }
}

export function hasPriceFeed(mint: PublicKey): boolean {
  return PYTH_FEED_IDS[mint.toBase58()] !== undefined;
}

export function getCachedPrice(mint: PublicKey): BigNumber | null {
  return priceCache.get(mint.toBase58())?.price ?? null;
}

export function getAllCachedPrices(): Map<string, BigNumber> {
  const result = new Map<string, BigNumber>();
  for (const [mint, cached] of priceCache) {
    result.set(mint, cached.price);
  }
  return result;
}

export function shutdownPriceFeed(): void {
  connection?.closeWebSocket();
  connection = null;
  priceCache.clear();
  log.info("Pyth price feed shut down");
}
