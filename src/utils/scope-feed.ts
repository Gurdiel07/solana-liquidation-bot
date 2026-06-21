import { Connection, PublicKey } from "@solana/web3.js";
import BigNumber from "bignumber.js";
import { createModuleLogger } from "./logger";

const log = createModuleLogger("SCOPE");

const SCOPE_PRICES_ACCOUNT = new PublicKey(
  "3t4JZcueEzTbVP6kLxXrL3VpWx45jDer4eqysweBchNH"
);

const HEADER_SIZE = 40;
const ENTRY_SIZE = 56;
const MAX_ENTRIES = 512;

export interface ScopePrice {
  value: BigNumber;
  lastUpdatedSlot: bigint;
  timestamp: number;
}

let scopeCache: Map<number, ScopePrice> | null = null;
let lastRefreshMs = 0;
const CACHE_TTL_MS = 5_000;

export async function refreshScopePrices(
  connection: Connection
): Promise<void> {
  if (scopeCache && Date.now() - lastRefreshMs < CACHE_TTL_MS) return;

  try {
    const info = await connection.getAccountInfo(SCOPE_PRICES_ACCOUNT);
    if (!info || info.data.length < HEADER_SIZE + ENTRY_SIZE) {
      log.error("Scope prices account not found or too small");
      return;
    }

    const d = info.data;
    const map = new Map<number, ScopePrice>();

    for (let i = 0; i < MAX_ENTRIES; i++) {
      const off = HEADER_SIZE + i * ENTRY_SIZE;
      if (off + 24 > d.length) break;

      const rawValue = d.readBigInt64LE(off);
      const exp = Number(d.readBigUInt64LE(off + 8));
      const slot = d.readBigUInt64LE(off + 16);
      const ts = Number(d.readBigUInt64LE(off + 24));

      if (rawValue === 0n) continue;

      const price = new BigNumber(rawValue.toString()).div(
        new BigNumber(10).pow(exp)
      );

      if (price.lte(0)) continue;

      map.set(i, { value: price, lastUpdatedSlot: slot, timestamp: ts });
    }

    scopeCache = map;
    lastRefreshMs = Date.now();
    log.debug(`Loaded ${map.size} Scope prices`);
  } catch (err) {
    log.error(`Failed to refresh Scope prices: ${err}`);
  }
}

export function getScopePrice(chainId: number): BigNumber | null {
  return scopeCache?.get(chainId)?.value ?? null;
}

export function getScopePriceEntry(chainId: number): ScopePrice | null {
  return scopeCache?.get(chainId) ?? null;
}

export function isScopeCacheReady(): boolean {
  return scopeCache !== null && scopeCache.size > 0;
}
