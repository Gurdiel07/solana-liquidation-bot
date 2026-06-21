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
// Verified against https://hermes.pyth.network/v2/price_feeds?asset_type=crypto

const PYTH_FEED_IDS: Record<string, string> = {
  // Core
  [TOKEN_MINTS.SOL.toBase58()]:
    "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d",
  [TOKEN_MINTS.USDC.toBase58()]:
    "eaa020c61cc479712813461ce153894a96a6c00b21ed0cfc2798d1f9a9e9c94a",
  [TOKEN_MINTS.USDT.toBase58()]:
    "2b89b9dc8fdf9f34709a5b106b472f0f39bb6ca9ce04b0fd7f2e971688e2e53b",
  // LSTs
  [TOKEN_MINTS.MSOL.toBase58()]:
    "c2289a6a43d2ce91c6f55caec370f4acc38a2ed477f58813334c6d03749ff2a4",
  [TOKEN_MINTS.BSOL.toBase58()]:
    "89875379e70f8fbadc17aef315adf3a8d5d160b811435537e03c97e8aac97d9c",
  [TOKEN_MINTS.JITOSOL.toBase58()]:
    "67be9f519b95cf24338801051f9a808eff0a578ccb388db73b7f6fe1de019ffb",
  [TOKEN_MINTS.INF.toBase58()]:
    "f51570985c642c49c2d6e50156390fdba80bb6d5f7fa389d2f012ced4f7d208f",
  // Memecoins / governance
  [TOKEN_MINTS.BONK.toBase58()]:
    "72b021217ca3fe68922a19aaf990109cb9d84e9ad004b4d2025ad6f529314419",
  [TOKEN_MINTS.WIF.toBase58()]:
    "4ca4beeca86f0d164160323817a4e42b10010a724c2217c6ee41b54cd4cc61fc",
  // DeFi protocol tokens
  [TOKEN_MINTS.JTO.toBase58()]:
    "b43660a5f790c69354b0729a5ef9d50d68f1df92107540210b9cccba1f947cc2",
  [TOKEN_MINTS.JUP.toBase58()]:
    "0a0408d619e9380abad35060f9192039ed5042fa6f82301d0e48bb52be830996",
  [TOKEN_MINTS.PYTH.toBase58()]:
    "0bbf28e9a841a1cc788f6a361b17ca072d0ea3098a1e5df1c3922d06719579ff",
  [TOKEN_MINTS.ORCA.toBase58()]:
    "37505261e557e251290b8c8899453064e8d760ed5c65a779726f2490980da74c",
  [TOKEN_MINTS.RAY.toBase58()]:
    "91568baa8beb53db23eb3fb7f22c6e8bd303d103919e19733f2bb642d3e7987a",
  [TOKEN_MINTS.MNDE.toBase58()]:
    "3607bf4d7b78666bd3736c7aacaf2fd2bc56caa8667d3224971ebe3c0623292a",
  [TOKEN_MINTS.HNT.toBase58()]:
    "649fdd7ec08e8e2a20f425729854e90293dcbe2376abc47197a14da6ff339756",
  // Stablecoins
  [TOKEN_MINTS.USDS.toBase58()]:
    "77f0971af11cc8bac224917275c1bf55f2319ed5c654a1ca955c82fa2d297ea1",
  [TOKEN_MINTS.PYUSD.toBase58()]:
    "c1da1b73d7f01e7ddd54b3766cf7fcd644395ad14f70aa706ec5384c59e76692",
  // Wormhole-wrapped assets (use the canonical price feed for each underlying)
  [TOKEN_MINTS.WBTC.toBase58()]:
    "c9d8b075a5c69303365ae23633d4e085199bf5c520a3b90fed1322a0342ffc33",
  [TOKEN_MINTS.WETH.toBase58()]:
    "9d4294bbcd1174d6f2003ec365831e64cc31d9f6f15a2b85399db8d5000960f6",
  [TOKEN_MINTS.TBTC.toBase58()]:
    "56a3121958b01f99fdc4e1fd01e81050602c7ace3a571918bb55c6a96657cca9",
  // LSTs (added — appeared as MarginFi bank mints without feeds)
  [TOKEN_MINTS.LST.toBase58()]:
    "12fb674ee496045b1d9cf7d5e65379acb026133c2ad69f3ed996fb9fe68e3a37",
  // jupSOL: Pyth only provides JUPSOL/SOL redemption rate (not USD) — no direct USD feed.
  // Positions with jupSOL collateral will show $0 and be filtered as false positives.
  // Memecoins / community tokens
  [TOKEN_MINTS.WEN.toBase58()]:
    "5169491cd7e2a44c98353b779d5eb612e4ac32e073f5cc534303d86307c2f1bc",
  [TOKEN_MINTS.SAMO.toBase58()]:
    "49601625e1a342c1f90c3fe6a03ae0251991a1d76e480d2741524c29037be28a",
  // Protocol / governance tokens
  // BLZE feed is deprecated but still returns prices; remove if it goes stale
  [TOKEN_MINTS.BLZE.toBase58()]:
    "93c3def9b169f49eed14c9d73ed0e942c666cf0e1290657ec82038ebb792c2a8",
  [TOKEN_MINTS.W.toBase58()]:
    "eff7446475e218517566ea99e72a4abec2e1bd8498b43b7d8331e29dcb059389",
  [TOKEN_MINTS.RENDER.toBase58()]:
    "3d4a2bd9535be6ce8059d75eadeba507b043257321aa544717c56fa19b49e35d",
  // Zeus Network BTC
  [TOKEN_MINTS.zBTC.toBase58()]:
    "3d824c7f7c26ed1c85421ecec8c754e6b52d66a4e45de20a9c9ea91de8b396f9",
  // Coinbase Wrapped Bitcoin (CBBTC/USD)
  [TOKEN_MINTS.cbBTC.toBase58()]:
    "2817d7bfe5c64b8ea956e9a26f573ef64e72e4d7891f2d6af9bcc93f7aff9a97",
  // Sanctum CLOUD governance token (CLOUD/USD)
  [TOKEN_MINTS.CLOUD.toBase58()]:
    "7358313661dcd4f842a1423aa4f7a05f009001c9113201c719621d3f1aa80a73",
  // Solayer USD stablecoin — SUSD/USD redemption rate (≈ $1.00+)
  [TOKEN_MINTS.sUSD.toBase58()]:
    "5eb440963482af6f5b17f072db2ce2427b5cc5d0014bd97821d10b98015c2f8e",
  // Tokens without Pyth feeds — will return $0 until a feed is added
  // SHDW (Shadow Drive):   SHDWyBxihqiCj6YekG2GUr7wqKLeLAMK1gHZck9pL6y — no Pyth feed
  // DUST (Dust Protocol):  DUSTawucrTsGU8hcqRdHDCbuYhCPADMLM2VcCb8VnFnQ — no Pyth feed
  // STEP (Step Finance):   StepAscQoEioFxxWGnh2sLBDFp9d8rvKz2Yp39iDpyT  — no Pyth feed
  // UXD  (UXD Stablecoin): 7kbnvuGBxxj8AG9qp8Scn56muWGaRaFqxg1FsRp3PaFT — no Pyth feed
  // STAR:  mint unknown — token seen in MarginFi banks, identity TBD
  // LFG:   mint unknown — token seen in MarginFi banks, identity TBD
  // 27G8MtK7VtTcCHkpASjSDdkWWYfoqT6ggEuKidVJidD4 — unknown token, no Pyth feed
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
const warnedMints = new Map<string, number>(); // mint -> lastWarnAt
const WARN_TTL_MS = 30 * 60_000;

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
    const lastWarnAt = warnedMints.get(mintStr) ?? 0;
    const now = Date.now();
    if (now - lastWarnAt > WARN_TTL_MS) {
      warnedMints.set(mintStr, now);
      log.warn(`No Pyth feed configured for mint ${mintStr}`);
    }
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
  warnedMints.clear();
  log.info("Pyth price feed shut down");
}
