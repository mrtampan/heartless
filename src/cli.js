#!/usr/bin/env node
import { listWallets, addWallet, removeWallet } from './wallets.js';
import { config } from './config.js';
import { telegramEnabled, sendHtml, sendMorningReport, setCopytradeEngine } from './telegram.js';
import { CopytradeEngine } from './copytrade.js';

const [, , cmd, ...args] = process.argv;

function printWallets() {
  const wallets = listWallets();
  if (!wallets.length) {
    console.log('No wallets are being tracked.');
    return;
  }
  console.log(`Total: ${wallets.length} wallet\n`);
  for (const w of wallets) {
    console.log(`  ${w.name.padEnd(18)} ${w.address}`);
  }
}

switch (cmd) {
  case 'add': {
    const [address, ...nameParts] = args;
    if (!address) { console.error('Usage: node src/cli.js add <address> [name]'); process.exit(1); }
    const res = addWallet({ address, name: nameParts.join(' ') });
    if (!res.ok) { console.error(`Failed: ${res.error}`); process.exit(1); }
    console.log(`${res.updated ? 'Updated' : 'Added'}: ${res.wallet.name} — ${res.wallet.address}`);
    break;
  }
  case 'remove': {
    const [address] = args;
    if (!address) { console.error('Usage: node src/cli.js remove <address>'); process.exit(1); }
    const res = removeWallet(address);
    if (!res.ok) { console.error(`Failed: ${res.error}`); process.exit(1); }
    console.log('Wallet removed.');
    break;
  }
  case 'wallets':
  case 'list':
    printWallets();
    break;
  case 'status': {
    const engine = new CopytradeEngine();
    const s = engine.getStatusSummary();
    console.log(`Mode: ${s.mode}`);
    console.log(`Open positions: ${s.openCount}/${s.maxPosition}`);
    console.log(`Closed positions: ${s.closedCount}`);
    console.log(`Total trades: ${s.totalTrades}`);
    console.log(`Realized PnL: ${s.totalRealizedPnlSol} SOL`);
    if (s.dryrunSolBalance != null) console.log(`Dryrun balance: ${s.dryrunSolBalance} SOL`);
    break;
  }
  case 'morning-report': {
    if (!telegramEnabled()) {
      console.error('Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in .env.');
      process.exitCode = 1;
      break;
    }

    try {
      setCopytradeEngine(new CopytradeEngine());
      const { date, sent, total } = await sendMorningReport();
      if (!total) {
        console.error(`No wallets or trade history to report for ${date} WIB.`);
        process.exitCode = 1;
        break;
      }

      const summary = `Sent ${sent}/${total} morning reports to Telegram for ${date} WIB.`;
      if (sent < total) {
        console.error(summary);
        process.exitCode = 1;
      } else {
        console.log(summary);
      }
    } catch (error) {
      console.error(`Could not send morning report: ${error.message}`);
      process.exitCode = 1;
    }
    break;
  }
  case 'test': {
    console.log('Primary RPC:', config.rpcUrl);
    console.log('Fallback RPC:', config.fallbackRpcUrl);
    console.log('Telegram token:', config.telegram.token ? 'ok' : 'belum diset');
    console.log('Telegram chat :', config.telegram.chatId || 'belum diset');
    console.log('Wallets:', listWallets().length);
    if (!telegramEnabled()) {
      console.error('\nTelegram is not configured; no test message was sent.');
      process.exit(1);
    }
    const res = await sendHtml('<b>Solana Wallet Trade Tracker</b>\nTelegram connection successful. Buy and sell notifications are ready.');
    if (res) console.log('\nTest message sent to Telegram.');
    else { console.error('\nCould not send message; check the bot token and chat ID.'); process.exit(1); }
    break;
  }
  default:
    console.log(`Solana Copytrade Trenches

Usage:
  node src/cli.js add <address> [name]   Track a wallet
  node src/cli.js remove <address>       Remove a wallet
  node src/cli.js wallets                List tracked wallets
  node src/cli.js status                 Show copytrade status
  node src/cli.js test                   Test Telegram connection
  npm run morning-report                 Send PnL morning report to Telegram
  npm start                              Start the copytrade bot`);
}
