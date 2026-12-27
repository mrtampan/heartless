import { TradeTracker } from './tracker.js';
import { CopytradeEngine } from './copytrade.js';
import { config } from './config.js';
import { listWallets } from './wallets.js';
import {
  telegramEnabled,
  listenCommands,
  stopCommandListener,
  setBalanceConnection,
  setCopytradeEngine,
} from './telegram.js';

async function main() {
  console.log('=== Solana Copytrade Trenches Bot ===');
  if (!telegramEnabled()) {
    console.error('ERROR: Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in .env.');
    process.exit(1);
  }
  const wallets = listWallets();
  if (!wallets.length) {
    console.error('ERROR: No tracked wallets. Add one with: node src/cli.js add <address> <name>');
    process.exit(1);
  }

  const copytrade = new CopytradeEngine();
  setCopytradeEngine(copytrade);

  const tracker = new TradeTracker({ copytrade });
  await tracker.start();
  setBalanceConnection(tracker.conn);

  const c = config.copytrade;
  console.log(
    `[copytrade] mode=${c.mode} | maxPos=${c.maxPosition} | buy=${c.buyAmountSol} SOL | minTarget=${c.minTargetBuySol} SOL | minAge=${c.minTokenAge}s | maxAge=${c.maxTokenAge}s | minLiquiditySol=${c.minLiquiditySol} SOL | minSolToOpen=${c.minSolToOpen} | gasReserve=${c.gasReserve}`,
  );
  console.log(
    `[notifications] rawTracker=${config.notifyRawTrackerTrades} | morningReport=${config.telegram.morningBriefingTime} WIB`,
  );
  console.log('Waiting for wallet buys and sells...');

  const shutdown = async (sig) => {
    console.log(`\n[${sig}] shutting down...`);
    stopCommandListener();
    await tracker.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  setInterval(() => {
    const s = tracker.stats;
    const cs = copytrade.getStatusSummary();
    console.log(`[stats] txs=${s.txs} buys=${s.buys} sells=${s.sells} openPos=${cs.openCount}/${cs.maxPosition} pnl=${cs.totalRealizedPnlSol} SOL queue=${tracker.queue.length}`);
  }, 120_000);

  listenCommands().catch((e) => {
    console.error('Fatal: command listener gagal:', e.message);
    process.exit(1);
  });
}

main().catch(e => {
  console.error('Fatal:', e.message);
  process.exit(1);
});
