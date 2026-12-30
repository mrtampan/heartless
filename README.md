# Solana Copytrade Trenches

Monitor tracked Solana wallets from `wallets.json` over WebSocket and automatically copytrade trenches token buys and sells (`dryrun` or `live` mode), with PnL tracking, `lesson.json` token snapshots, and a daily 08:10 WIB Morning Report PnL on Telegram.

## Features

- Real-time on-chain wallet transaction monitoring over WebSocket using balance-delta trade detection (DEX-agnostic).
- If the primary RPC fails, the tracker switches to the fallback RPC and resubscribes to tracked wallets. It probes the primary HTTP RPC every 30 seconds and switches back after two consecutive successful checks.
- Automatic copytrade **BUY** when a monitored wallet buys with at least `0.1` SOL (`minTargetBuySol`), subject to `maxPosition`, `minTokenAge`, `maxTokenAge`, `minLiquiditySol`, `minSolToOpen`, and `gasReserve`.
- Any sell by a monitored wallet triggers a full exit of the bot's open position for that token. By default, two copy-buys for the same token within 24 hours pause further copy-buys for 24 hours from the latest buy, including across restarts.
- Raw tracker notifications are disabled by default. Telegram sends copytrade **BUY**, **SELL**, and **SKIP** alerts for live-feed signals, plus the **08:10 WIB Morning Report PnL**.
- Persists transactions, positions, dryrun balance, and pending live-feed SELL signals in `state.json`. Pending sells resume after restart. For live swaps, the signed transaction is saved before broadcast so the tracker can check its signature before retrying.
- Saves complete token market & on-chain details for every bought token in `lesson.json` for post-trade analysis.

## Setup

Node.js 18 or later is required.

```sh
npm install
cp .env.example .env
cp user-config.json.example user-config.json
cp wallets.json.example wallets.json
```

Set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` in `.env` (and `PRIVATE_KEY` if running `mode=live`).

## Configuration (`user-config.json`)

- `mode`: `"dryrun"` or `"live"`
- `maxPosition`: maximum concurrent open positions
- `minTokenAge`: minimum token age in seconds (`0` = disabled)
- `maxTokenAge`: maximum token age in hours (`168` = 7 days, `0` = disabled). When enabled, a missing token age skips the buy. If migrating a previous limit in seconds, divide it by 3600 to retain the same duration.
- `minLiquiditySol`: minimum estimated pool liquidity in SOL required for a copy-buy (`0` = disabled)
- `minSolToOpen`: minimum available SOL (above `gasReserve`) required to open a position
- `gasReserve`: SOL reserved for transaction fees
- `minTargetBuySol`: minimum SOL spent by the monitored wallet to trigger a copy-buy (default `0.1`)
- `buyAmountSol`: SOL amount per copytrade buy (default `0.1`)
- `repeatBuyCooldownEnabled` enables the cooldown (default `true`).
- `repeatBuyCooldownTriggerCount` sets how many successful copy-buys within the cooldown window trigger the pause for the same token and mode (default `2`, minimum `1`).
- `repeatBuyCooldownHours` sets the counting window and cooldown duration in hours (default `24`, `0` disables the cooldown).

## Add Tracked Wallets

```sh
node src/cli.js add <wallet-address> "Wallet Name"
node src/cli.js wallets
node src/cli.js remove <wallet-address>
node src/cli.js status
node src/cli.js test
```

Telegram commands:

| Command | Description |
|---|---|
| `/status` | Show copytrade mode, balance, and realized PnL summary |
| `/positions` | List open copytrade positions |
| `/morning_report` | Send the PnL morning report (WIB) |
| `/addwallet <address> [name]` | Add a tracked wallet |
| `/removewallet <address>` | Remove a tracked wallet |
| `/wallets` | List tracked wallets |
| `/balances [wallet]` | Show SOL and SPL token balances |
| `/help` | Show available bot commands |

## Run

```sh
npm start
```

For PM2:

```sh
pm2 start ecosystem.config.cjs
pm2 save
pm2 logs heartless
```

## Tests

```sh
npm test
```
