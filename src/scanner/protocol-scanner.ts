import { Connection } from "@solana/web3.js";
import { Position, Protocol } from "../types";

/**
 * Base interface for protocol-specific scanners.
 * Each protocol (Solend, MarginFi, Kamino) implements this.
 */
export interface IProtocolScanner {
  protocol: Protocol;

  /** Fetch all accounts that have active borrow positions */
  fetchAllPositions(connection: Connection): Promise<Position[]>;

  /** Fetch only positions below a certain health factor threshold */
  fetchLiquidatablePositions(
    connection: Connection,
    maxHealthFactor: number
  ): Promise<Position[]>;
}
