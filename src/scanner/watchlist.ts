import { PublicKey } from "@solana/web3.js";
import { createModuleLogger } from "../utils/logger";

const log = createModuleLogger("WATCHLIST");

interface WatchlistEntry {
  address: PublicKey;
  hf: number;
  protocol: string;
}

export class Watchlist {
  private entries = new Map<string, WatchlistEntry>();
  private threshold: number;

  constructor(threshold = 1.2) {
    this.threshold = threshold;
  }

  add(address: PublicKey, healthFactor: number, protocol?: string): boolean {
    if (healthFactor > this.threshold || healthFactor <= 0) return false;

    const key = address.toBase58();
    const isNew = !this.entries.has(key);
    this.entries.set(key, { address, hf: healthFactor, protocol: protocol || "unknown" });

    if (isNew) {
      log.info(
        `Added ${key.slice(0, 8)}... (HF=${healthFactor.toFixed(4)}) — watching ${this.entries.size} accounts`
      );
    }

    return isNew;
  }

  remove(address: PublicKey): boolean {
    const key = address.toBase58();
    const had = this.entries.delete(key);

    if (had) {
      log.info(
        `Removed ${key.slice(0, 8)}... — watching ${this.entries.size} accounts`
      );
    }

    return had;
  }

  getAll(): PublicKey[] {
    return [...this.entries.values()].map((e) => e.address);
  }

  size(): number {
    return this.entries.size;
  }

  getEntriesSorted(): WatchlistEntry[] {
    return [...this.entries.values()].sort((a, b) => a.hf - b.hf);
  }

  updateHf(address: PublicKey, hf: number): void {
    const key = address.toBase58();
    const existing = this.entries.get(key);
    if (!existing) return;

    if (hf > this.threshold) {
      this.remove(address);
    } else {
      this.entries.set(key, { address, hf, protocol: existing.protocol });
    }
  }

  has(address: PublicKey): boolean {
    return this.entries.has(address.toBase58());
  }

  getProtocol(address: PublicKey): string | undefined {
    return this.entries.get(address.toBase58())?.protocol;
  }
}
