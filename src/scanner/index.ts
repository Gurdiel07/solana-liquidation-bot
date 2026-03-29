import { Connection, PublicKey } from "@solana/web3.js";
import { Position, BotConfig, Protocol } from "../types";
import { IProtocolScanner } from "./protocol-scanner";
import { MarginFiScanner } from "./marginfi-scanner";
import { SolendScanner } from "./solend-scanner";
import { KaminoScanner } from "./kamino-scanner";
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
  private _watchlist: Watchlist;
  private hfThreshold: number;

  constructor(config: BotConfig) {
    this.connection = getConnection(config);
    this.hfThreshold = config.watchlistHfThreshold;
    this._watchlist = new Watchlist(this.hfThreshold);

    this.mfiScanner = new MarginFiScanner();
    this.scanners.push(this.mfiScanner);
    this.scanners.push(new SolendScanner());
    this.scanners.push(new KaminoScanner());
    initPriceFeed();
    log.info(
      `Scanner initialized with ${this.scanners.length} protocol(s): ${this.scanners.map((s) => s.protocol).join(", ")}`
    );
  }

  get watchlist(): Watchlist {
    return this._watchlist;
  }

  get accountParser(): (addr: PublicKey, data: Buffer) => Promise<Position | null> {
    return (addr, data) =>
      this.mfiScanner.parseOneAccount(addr, data, this.connection);
  }

  async scanOnce(): Promise<Position[]> {
    this.scanCount++;
    log.info(`--- Scan #${this.scanCount} ---`);

    await refreshAllPrices();

    const allPositions: Position[] = [];

    for (const scanner of this.scanners) {
      try {
        const positions = await scanner.fetchLiquidatablePositions(
          this.connection,
          this.hfThreshold
        );
        allPositions.push(...positions);
        log.info(
          `${scanner.protocol}: ${positions.length} near-liquidation positions (HF ≤ ${this.hfThreshold})`
        );
      } catch (err) {
        log.error(`${scanner.protocol} scan failed: ${err}`);
      }
    }

    allPositions.sort((a, b) => a.healthFactor.minus(b.healthFactor).toNumber());

    for (const pos of allPositions) {
      this._watchlist.add(pos.accountAddress, pos.healthFactor.toNumber());
    }

    if (allPositions.length > 0) {
      log.info(
        `Total opportunities: ${allPositions.length} | Best: HF=${allPositions[0].healthFactor.toFixed(4)} | Watchlist: ${this._watchlist.size()}`
      );
    }

    return allPositions;
  }

  async startLoop(intervalMs: number, onPositions: (positions: Position[]) => Promise<void>): Promise<void> {
    this.isRunning = true;
    log.info(`Starting scan loop (interval: ${intervalMs}ms, watchlist threshold: ${this.hfThreshold})`);

    while (this.isRunning) {
      try {
        const positions = await this.scanOnce();
        if (positions.length > 0) {
          await onPositions(positions);
        }
      } catch (err) {
        log.error(`Scan loop error: ${err}`);
      }

      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }

  stop(): void {
    this.isRunning = false;
    shutdownPriceFeed();
    log.info("Scanner stopped");
  }
}
