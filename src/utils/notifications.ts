import { BotConfig, LiquidationResult } from "../types";
import { createModuleLogger } from "./logger";

const log = createModuleLogger("NOTIFY");

let telegramBot: any = null;

async function getTelegramBot(config: BotConfig) {
  if (!config.telegramBotToken || !config.telegramChatId) return null;

  if (!telegramBot) {
    const TelegramBot = (await import("node-telegram-bot-api")).default;
    telegramBot = new TelegramBot(config.telegramBotToken, { polling: false });
  }
  return telegramBot;
}

export async function sendTelegramMessage(config: BotConfig, message: string): Promise<void> {
  const bot = await getTelegramBot(config);
  if (!bot || !config.telegramChatId) return;

  try {
    await bot.sendMessage(config.telegramChatId, message, { parse_mode: "Markdown" });
  } catch (err) {
    log.error(`Telegram send failed: ${err}`);
  }
}

export async function notifyLiquidationSuccess(
  config: BotConfig,
  result: LiquidationResult
): Promise<void> {
  const { opportunity, txSignature, actualProfitUsd } = result;
  const msg = [
    `✅ *LIQUIDATION SUCCESS*`,
    `Protocol: ${opportunity.position.protocol}`,
    `Profit: $${actualProfitUsd?.toFixed(2) || "?"}`,
    `Debt repaid: ${opportunity.debtToRepay.symbol} $${opportunity.debtToRepay.valueUsd.toFixed(2)}`,
    `TX: \`${txSignature}\``,
  ].join("\n");

  log.info(msg.replace(/[*`]/g, ""));
  await sendTelegramMessage(config, msg);
}

export async function notifyLiquidationFailed(
  config: BotConfig,
  result: LiquidationResult
): Promise<void> {
  const msg = [
    `❌ *LIQUIDATION FAILED*`,
    `Protocol: ${result.opportunity.position.protocol}`,
    `Error: ${result.error}`,
  ].join("\n");

  log.warn(msg.replace(/[*`]/g, ""));
  await sendTelegramMessage(config, msg);
}

export async function notifyBotStarted(config: BotConfig): Promise<void> {
  const msg = `🤖 *Bot started* on ${config.useDevnet ? "DEVNET" : "MAINNET"}`;
  log.info("Bot started notification sent");
  await sendTelegramMessage(config, msg);
}
