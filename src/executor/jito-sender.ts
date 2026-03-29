import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
} from "@solana/web3.js";
import bs58 from "bs58";
import { createModuleLogger } from "../utils/logger";

const log = createModuleLogger("JITO");

const DEFAULT_JITO_API =
  "https://mainnet.block-engine.jito.wtf/api/v1/bundles";

const JITO_TIP_ACCOUNTS: PublicKey[] = [
  "96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5",
  "HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe",
  "Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY",
  "ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49",
  "DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh",
  "ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt",
  "DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL",
  "3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT",
].map((addr) => new PublicKey(addr));

// ─── Types ───

export type JitoBundleStatus =
  | "Invalid"
  | "Pending"
  | "Failed"
  | "Landed";

export interface BundleStatusResult {
  bundleId: string;
  status: JitoBundleStatus;
  landedSlot?: number;
}

// ─── Class ───

export class JitoSender {
  private apiUrl: string;

  constructor(
    private connection: Connection,
    private wallet: Keypair,
    apiUrl?: string
  ) {
    this.apiUrl = apiUrl ?? DEFAULT_JITO_API;
    log.info(`Jito Block Engine: ${this.apiUrl}`);
  }

  /**
   * Send a signed transaction as a Jito bundle with a tip.
   * Creates a separate tip TX and submits both atomically.
   *
   * @returns The bundle ID assigned by the block engine.
   */
  async sendBundle(
    signedTx: Transaction,
    tipLamports: number
  ): Promise<string> {
    const tipAccount =
      JITO_TIP_ACCOUNTS[
        Math.floor(Math.random() * JITO_TIP_ACCOUNTS.length)
      ];

    // Build & sign tip transaction
    const tipTx = new Transaction().add(
      SystemProgram.transfer({
        fromPubkey: this.wallet.publicKey,
        toPubkey: tipAccount,
        lamports: tipLamports,
      })
    );
    const { blockhash } = await this.connection.getLatestBlockhash(
      "confirmed"
    );
    tipTx.recentBlockhash = blockhash;
    tipTx.feePayer = this.wallet.publicKey;
    tipTx.sign(this.wallet);

    // Serialize both as base58
    const mainB58 = bs58.encode(signedTx.serialize());
    const tipB58 = bs58.encode(tipTx.serialize());

    log.info(
      `Sending bundle: tip=${tipLamports} lamports ` +
        `(${(tipLamports / 1e9).toFixed(6)} SOL) → ${tipAccount.toBase58().slice(0, 8)}...`
    );

    const res = await fetch(this.apiUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "sendBundle",
        params: [[mainB58, tipB58]],
      }),
    });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Jito API ${res.status}: ${text}`);
    }

    const data = (await res.json()) as {
      result?: string;
      error?: { message: string };
    };

    if (data.error) {
      throw new Error(
        `Jito bundle rejected: ${data.error.message ?? JSON.stringify(data.error)}`
      );
    }

    const bundleId = data.result!;
    log.info(`Bundle sent: ${bundleId}`);
    return bundleId;
  }

  /**
   * Poll the block engine until the bundle reaches a terminal state
   * (Landed / Failed / Invalid) or the timeout expires.
   */
  async waitForConfirmation(
    bundleId: string,
    timeoutMs = 30_000
  ): Promise<BundleStatusResult> {
    const deadline = Date.now() + timeoutMs;
    let last: JitoBundleStatus = "Pending";

    while (Date.now() < deadline) {
      const status = await this.fetchBundleStatus(bundleId);
      if (status) {
        last = status.status;
        if (last === "Landed" || last === "Failed" || last === "Invalid") {
          return status;
        }
      }
      await sleep(2_000);
    }

    log.warn(
      `Bundle ${bundleId.slice(0, 12)}... timed out after ${timeoutMs}ms (last: ${last})`
    );
    return { bundleId, status: last };
  }

  // ─── Internals ───

  private async fetchBundleStatus(
    bundleId: string
  ): Promise<BundleStatusResult | null> {
    try {
      const res = await fetch(this.apiUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "getBundleStatuses",
          params: [[bundleId]],
        }),
      });

      if (!res.ok) return null;

      const data = (await res.json()) as {
        result?: { value?: Array<Record<string, unknown>> };
      };
      const values = data.result?.value;
      if (!values || values.length === 0) return null;

      const entry = values[0];
      return {
        bundleId,
        status: normalizeStatus(
          (entry.confirmation_status ?? entry.status) as string
        ),
        landedSlot: entry.slot as number | undefined,
      };
    } catch {
      return null;
    }
  }
}

// ─── Helpers ───

function normalizeStatus(raw: string | undefined): JitoBundleStatus {
  switch (raw?.toLowerCase()) {
    case "landed":
    case "confirmed":
    case "finalized":
      return "Landed";
    case "failed":
      return "Failed";
    case "invalid":
      return "Invalid";
    default:
      return "Pending";
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
