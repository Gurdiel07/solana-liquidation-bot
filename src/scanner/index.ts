import { Connection } from "@solana/web3.js";
import { Position, BotConfig, Protocol } from "../types";
import { IProtocolScanner } from "./protocol-scanner";
import { MarginFiScanner } from "./marginfi-scanner";
import { HEALTH_FACTOR_ALERT_THRESHOLD } from "../config/constants";
import { getConnection } from "../utils/rpc";
import { createModuleLogger } from "../utils/logger";
import { initPriceFeed, refreshAllPrices, shutdownPriceFeed } from "../utils/price-feed";

const log = createModuleLogger("SCANNER");

export class Scanner {
  private scanners: IProtocolScanner[] = [];
  private connection: Connection;
  private isRunning = false;
  private scanCount = 0;

  constructor(config: BotConfig) {
    this.connection = getConnection(config);
    this.scanners.push(new MarginFiScanner());
    // TODO: Add SolendScanner and KaminoScanner
    initPriceFeed();
    log.info(
      `Scanner initialized with ${this.scanners.length} protocol(s): ${this.scanners.map((s) => s.protocol).join(", ")}`
    );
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
          HEALTH_FACTOR_ALERT_THRESHOLD.toNumber()
        );
        allPositions.push(...positions);
        log.info(
          `${scanner.protocol}: ${positions.length} near-liquidation positions`
        );
      } catch (err) {
        log.error(`${scanner.protocol} scan failed: ${err}`);
      }
    }

    // Sort by health factor ascending (most urgent first)
    allPositions.sort((a, b) => a.healthFactor.minus(b.healthFactor).toNumber());

    if (allPositions.length > 0) {
      log.info(
        `Total opportunities: ${allPositions.length} | Best: HF=${allPositions[0].healthFactor.toFixed(4)}`
      );
    }

    return allPositions;
  }

  async startLoop(intervalMs: number, onPositions: (positions: Position[]) => Promise<void>): Promise<void> {
    this.isRunning = true;
    log.info(`Starting scan loop (interval: ${intervalMs}ms)`);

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
