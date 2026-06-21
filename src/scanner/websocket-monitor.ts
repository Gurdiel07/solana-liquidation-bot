import { Connection, PublicKey } from "@solana/web3.js";
import { Position } from "../types";
import { Watchlist } from "./watchlist";
import { createModuleLogger } from "../utils/logger";

const log = createModuleLogger("WS_MONITOR");

export type AccountParser = (
  address: PublicKey,
  data: Buffer
) => Promise<Position | null>;

export type AlertCallback = (position: Position) => void;

export class WebSocketMonitor {
  private subscriptions = new Map<string, number>();
  private processing = new Set<string>();
  private alertHf: number;

  constructor(
    private connection: Connection,
    private parser: AccountParser,
    private onAlert: AlertCallback,
    private threshold: number,
    private maxSubscriptions: number,
    private watchlist: Watchlist
  ) {
    // Alert slightly before HF reaches 1.0 to beat competitors, while still allowing
    // preflight/risk guards to reject false positives.
    const env = parseFloat(process.env.WS_ALERT_HF || "");
    this.alertHf = Number.isFinite(env) && env > 0 ? env : 1.02;
  }

  subscribe(address: PublicKey): void {
    const key = address.toBase58();
    if (this.subscriptions.has(key)) return;
    if (this.subscriptions.size >= this.maxSubscriptions) return;

    const subId = this.connection.onAccountChange(
      address,
      async (accountInfo) => {
        if (this.processing.has(key)) return;
        this.processing.add(key);
        try {
          const position = await this.parser(
            address,
            accountInfo.data as Buffer
          );
          if (!position) return;

          const hf = position.healthFactor.toNumber();

          if (position.healthFactor.lte(this.alertHf)) {
            log.info(
              `Alert: ${key.slice(0, 8)}... HF dropped to ${hf.toFixed(4)}!`
            );
            this.watchlist.updateHf(address, hf);
            this.onAlert(position);
          } else if (position.healthFactor.gt(this.threshold)) {
            log.info(
              `${key.slice(0, 8)}... HF recovered to ${hf.toFixed(4)} — removing`
            );
            this.watchlist.remove(address);
            this.unsubscribe(address);
          } else {
            this.watchlist.updateHf(address, hf);
          }
        } catch (err) {
          log.warn(
            `Parse failed for ${key.slice(0, 8)}...: ${err instanceof Error ? err.message : String(err)}`
          );
        } finally {
          this.processing.delete(key);
        }
      },
      "confirmed"
    );

    this.subscriptions.set(key, subId);
  }

  unsubscribe(address: PublicKey): void {
    const key = address.toBase58();
    const subId = this.subscriptions.get(key);
    if (subId !== undefined) {
      this.connection.removeAccountChangeListener(subId);
      this.subscriptions.delete(key);
    }
  }

  syncWithWatchlist(): void {
    const sorted = this.watchlist.getEntriesSorted();
    const desired = new Set(
      sorted.slice(0, this.maxSubscriptions).map((e) => e.address.toBase58())
    );

    for (const key of [...this.subscriptions.keys()]) {
      if (!desired.has(key)) {
        this.unsubscribe(new PublicKey(key));
      }
    }

    for (const entry of sorted.slice(0, this.maxSubscriptions)) {
      this.subscribe(entry.address);
    }

    const wlSize = this.watchlist.size();
    const subSize = this.subscriptions.size;
    if (wlSize > 0) {
      log.info(
        `Subscribed to ${subSize} accounts` +
          (wlSize > subSize
            ? ` (watchlist: ${wlSize}, capped at ${this.maxSubscriptions})`
            : ` (watchlist: ${wlSize})`)
      );
    }
  }

  shutdown(): void {
    for (const [, subId] of this.subscriptions) {
      this.connection.removeAccountChangeListener(subId);
    }
    this.subscriptions.clear();
    log.info("All WebSocket subscriptions removed");
  }

  get activeSubscriptions(): number {
    return this.subscriptions.size;
  }
}
