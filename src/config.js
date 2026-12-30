import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
dotenv.config({ path: path.join(ROOT, '.env') });

const num = (v, d) => (v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d);
const bool = (v, d) => {
  if (v === undefined || v === null || v === '') return d;
  if (typeof v === 'boolean') return v;
  return String(v).toLowerCase() === 'true';
};

function loadJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

const userConfig = loadJson(path.join(ROOT, 'user-config.json'), {});
const copyFileConfig = userConfig.copytrade || userConfig;
const briefingTime = process.env.MORNING_BRIEFING_TIME || userConfig.morningBriefingTime || '08:10';
if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(briefingTime)) {
  throw new Error('MORNING_BRIEFING_TIME must be HH:MM (WIB)');
}

const rawMode = String(copyFileConfig.mode || 'dryrun').toLowerCase();
if (rawMode !== 'dryrun' && rawMode !== 'live') {
  throw new Error('user-config.json mode must be "dryrun" or "live"');
}

export const DEFAULT_REPEAT_BUY_COOLDOWN = {
  repeatBuyCooldownEnabled: true,
  repeatBuyCooldownTriggerCount: 2,
  repeatBuyCooldownHours: 24,
};
export const ROOT_DIR = ROOT;
export const paths = {
  root: ROOT,
  wallets: path.join(ROOT, 'wallets.json'),
  state: path.join(ROOT, 'state.json'),
  lessons: path.join(ROOT, 'lesson.json'),
  userConfig: path.join(ROOT, 'user-config.json'),
  logDir: path.join(ROOT, 'logs'),
};

export const config = {
  rpcUrl: process.env.RPC_URL || userConfig.rpcUrl || 'https://solana-rpc.publicnode.com',
  fallbackRpcUrl: process.env.FALLBACK_RPC_URL || userConfig.fallbackRpcUrl || 'https://api.mainnet-beta.solana.com',
  wsUrl: process.env.WS_URL || userConfig.wsUrl || 'wss://solana-rpc.publicnode.com',
  fallbackWsUrl: process.env.FALLBACK_WS_URL || userConfig.fallbackWsUrl || 'wss://api.mainnet-beta.solana.com',
  telegram: {
    morningBriefingTime: briefingTime,
    token: process.env.TELEGRAM_BOT_TOKEN || userConfig.telegramBotToken || '',
    chatId: Number(process.env.TELEGRAM_CHAT_ID || userConfig.telegramChatId) || 0,
    pollTimeoutSec: Math.max(0, Math.min(50, num(process.env.TELEGRAM_POLL_TIMEOUT_SEC ?? userConfig.telegramPollTimeoutSec, 30))),
    pollIdleDelayMs: Math.max(1000, num(process.env.TELEGRAM_POLL_IDLE_DELAY_MS ?? userConfig.telegramPollIdleDelayMs, 2000)),
    pollMaxBackoffMs: Math.max(5000, num(process.env.TELEGRAM_POLL_MAX_BACKOFF_MS ?? userConfig.telegramPollMaxBackoffMs, 60_000)),
  },
  // Disable raw solana-trade-tracker notifications by default (notify only on copytrade buy/sell)
  notifyRawTrackerTrades: bool(process.env.NOTIFY_RAW_TRACKER_TRADES ?? userConfig.notifyRawTrackerTrades, false),
  // Minimum USD value of a trade to report (0 = report all trades)
  minTradeUsd: num(process.env.MIN_TRADE_USD ?? userConfig.minTradeUsd, 0),
  // How far back to backfill on startup (minutes)
  backfillMinutes: num(process.env.BACKFILL_MINUTES ?? userConfig.backfillMinutes, 10),
  jupiterApiKey: process.env.JUPITER_API_KEY || userConfig.jupiterApiKey || '',
  privateKey: process.env.PRIVATE_KEY || '',
  solMint: 'So11111111111111111111111111111111111111112',
  usdcMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  usdtMint: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
  copytrade: {
    mode: rawMode,
    maxPosition: Math.max(1, num(copyFileConfig.maxPosition, 5)),
    minTokenAge: Math.max(0, num(copyFileConfig.minTokenAge, 0)),
    maxTokenAge: Math.max(0, num(copyFileConfig.maxTokenAge, 0)),
    minLiquiditySol: Math.max(0, num(
      copyFileConfig.minLiquiditySol,
      num(copyFileConfig.deployAmountSol, num(copyFileConfig.minDeploySol, 0)),
    )),
    minSolToOpen: Math.max(0, num(copyFileConfig.minSolToOpen, 0.1)),
    gasReserve: Math.max(0, num(copyFileConfig.gasReserve, 0.05)),
    minTargetBuySol: Math.max(0, num(copyFileConfig.minTargetBuySol, 0.1)),
    buyAmountSol: Math.max(0.001, num(copyFileConfig.buyAmountSol, 0.1)),
    slippageBps: Math.max(10, num(copyFileConfig.slippageBps, 500)),
    dryrunInitialSol: Math.max(0, num(copyFileConfig.dryrunInitialSol, 10)),
    repeatBuyCooldownEnabled: bool(copyFileConfig.repeatBuyCooldownEnabled, DEFAULT_REPEAT_BUY_COOLDOWN.repeatBuyCooldownEnabled),
    repeatBuyCooldownTriggerCount: Math.max(1, Math.trunc(num(
      copyFileConfig.repeatBuyCooldownTriggerCount, DEFAULT_REPEAT_BUY_COOLDOWN.repeatBuyCooldownTriggerCount,
    ))),
    repeatBuyCooldownHours: Math.max(0, num(copyFileConfig.repeatBuyCooldownHours, DEFAULT_REPEAT_BUY_COOLDOWN.repeatBuyCooldownHours)),
    allowMultipleBuysPerToken: bool(copyFileConfig.allowMultipleBuysPerToken, false),
  },
};
