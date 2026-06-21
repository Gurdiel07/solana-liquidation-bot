import { Connection, PublicKey } from "@solana/web3.js";
import { Position, BotConfig, Protocol } from "../types";
import { IProtocolScanner } from "./protocol-scanner";
import { MarginFiScanner } from "./marginfi-scanner";
import { SolendScanner } from "./solend-scanner";
import { KaminoScanner } from "./kamino-scanner";
import { DriftScanner } from "./drift-scanner";
import { Watchlist } from "./watchlist";
import { getConnection } from "../utils/rpc";
import { createModuleLogger } from "../utils/logger";
import { initPriceFeed, refreshAllPrices, shutdownPriceFeed } from "../utils/price-feed";

const log = createModuleLogger("SCANNER");

export class Scanner {
  private scanners: IProtocolScanner[] = [];
  private connection: Connection;
  private isRunning = false;
  private scanCount = 0;
  private mfiScanner: MarginFiScanner;
  private kaminoScanner: KaminoScanner;
  private solendScanner: SolendScanner;
  private _watchlist: Watchlist;
  private hfThreshold: number;

  constructor(config: BotConfig) {
    this.connection = getConnection(config);
    this.hfThreshold = config.watchlistHfThreshold;
    this._watchlist = new Watchlist(this.hfThreshold);

    this.mfiScanner = new MarginFiScanner();
    this.solendScanner = new SolendScanner();
    this.kaminoScanner = new KaminoScanner();
    this.scanners.push(this.mfiScanner);
    this.scanners.push(this.solendScanner);
    this.scanners.push(this.kaminoScanner);
    this.scanners.push(new DriftScanner());
    initPriceFeed();
    log.info(
      `Scanner initialized with ${this.scanners.length} protocol(s): ${this.scanners.map((s) => s.protocol).join(", ")}`
    );
  }

  get watchlist(): Watchlist {
    return this._watchlist;
  }

  private async parseAccountFull(
    protocol: string,
    address: PublicKey,
    data: Buffer
  ): Promise<Position | null> {
    if (protocol === Protocol.KAMINO) {
      return this.kaminoScanner.parseOneAccount(address, data, this.connection);
    } else if (protocol === Protocol.SOLEND) {
      return this.solendScanner.parseOneAccount(address, data, this.connection);
    } else if (protocol === Protocol.MARGINFI) {
      return this.mfiScanner.parseOneAccount(address, data, this.connection);
    }
    return null;
  }

  get accountParser(): (
    addr: PublicKey,
    data: Buffer
  ) => Promise<Position | null> {
    return async (addr, data) => {
      const protocol = this._watchlist.getProtocol(addr);
      if (!protocol || protocol === "unknown") {
        return this.mfiScanner.parseOneAccount(addr, data, this.connection);
      }
      try {
        return await this.parseAccountFull(protocol, addr, data);
      } catch {
        return null;
      }
    };
  }

  async scanOnce(): Promise<Position[]> {
    this.scanCount++;
    log.info(`--- Scan #${this.scanCount} ---`);

    await refreshAllPrices();

    const hotAccounts = this._watchlist
      .getEntriesSorted()
      .filter((e) => e.hf < 1.08)
      .slice(0, 150);

    const [scanResults, hotResults] = await Promise.all([
      Promise.allSettled(
        this.scanners.map(async (scanner) => {
          const positions = await scanner.fetchLiquidatablePositions(
            this.connection,
            this.hfThreshold
          );
          log.info(
            `${scanner.protocol}: ${positions.length} near-liquidation positions (HF ≤ ${this.hfThreshold})`
          );
          return positions;
        })
      ),
      this.refreshHotAccounts(hotAccounts.map((e) => e.address)),
    ]);

    const allPositions: Position[] = [];
    for (let i = 0; i < scanResults.length; i++) {
      const r = scanResults[i];
      if (r.status === "fulfilled") {
        allPositions.push(...r.value);
      } else {
        log.error(`${this.scanners[i].protocol} scan failed: ${r.reason}`);
      }
    }

    const seen = new Set(allPositions.map((p) => p.accountAddress.toBase58()));
    for (const pos of hotResults) {
      if (!seen.has(pos.accountAddress.toBase58())) {
        allPositions.push(pos);
      }
    }

    allPositions.sort((a, b) => a.healthFactor.minus(b.healthFactor).toNumber());

    for (const pos of allPositions) {
      this._watchlist.add(pos.accountAddress, pos.healthFactor.toNumber(), pos.protocol);
    }

    if (allPositions.length > 0) {
      log.info(
        `Total opportunities: ${allPositions.length} | Best: HF=${allPositions[0].healthFactor.toFixed(4)} | Watchlist: ${this._watchlist.size()} | Hot re-checked: ${hotAccounts.length}`
      );
    }

    return allPositions;
  }

  private async refreshHotAccounts(addresses: PublicKey[]): Promise<Position[]> {
    if (addresses.length === 0) return [];

    const positions: Position[] = [];
    const BATCH = 100;

    for (let i = 0; i < addresses.length; i += BATCH) {
      const batch = addresses.slice(i, i + BATCH);
      try {
        const infos = await this.connection.getMultipleAccountsInfo(batch);
        for (let j = 0; j < batch.length; j++) {
          const info = infos[j];
          if (!info) continue;
          try {
            const protocol = this._watchlist.getProtocol(batch[j]) || Protocol.MARGINFI;
            const pos = await this.parseAccountFull(
              protocol,
              batch[j],
              info.data as Buffer
            );
            if (pos && pos.healthFactor.lte(this.hfThreshold)) {
              positions.push(pos);
            }
          } catch {
            // skip unparseable
          }
        }
      } catch {
        // batch fetch failed
      }
    }

    if (positions.length > 0) {
      log.info(`[HOT] Re-checked ${addresses.length} hot accounts → ${positions.length} still near liquidation`);
    }
    return positions;
  }

  async startLoop(intervalMs: number, onPositions: (positions: Position[]) => Promise<void>): Promise<void> {
    this.isRunning = true;
    log.info(`Starting scan loop (interval: ${intervalMs}ms, watchlist threshold: ${this.hfThreshold})`);

    while (this.isRunning) {
      const scanStart = Date.now();
      try {
        const positions = await this.scanOnce();
        if (positions.length > 0) {
          onPositions(positions).catch((err) =>
            log.error(`Position processing error: ${err}`)
          );
        }
      } catch (err) {
        log.error(`Scan loop error: ${err}`);
      }

      const elapsed = Date.now() - scanStart;
      const delay = Math.max(0, intervalMs - elapsed);
      if (delay > 0) {
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  stop(): void {
    this.isRunning = false;
    shutdownPriceFeed();
    log.info("Scanner stopped");
  }
}
