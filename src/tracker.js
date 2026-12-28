import { Connection, PublicKey } from '@solana/web3.js';
import { config, paths } from './config.js';
import { identifyTrades } from './trade.js';
import { listWallets } from './wallets.js';
import { solPriceUsd, tokenMeta, tokenLabel } from './price.js';
import { notifyTrade, sendHtml, setBalanceConnection } from './telegram.js';
import { loadState, saveState, buildPositions, briefingDay, formatBriefings } from './monitoring.js';

const RPC_HEALTH_INTERVAL_MS = 30_000;
const RPC_HEALTH_TIMEOUT_MS = 5_000;
const PRIMARY_RECOVERY_CHECKS = 2;

export class TradeTracker {
  constructor(options = {}) {
    this.copytrade = options.copytrade || null;
    this.statePath = options.statePath || paths.state;
    this.state = loadState(this.statePath);
    this.seen = new Set(this.state.seen);
    this.recorded = new Set(
      Object.entries(this.state.trades).flatMap(([wallet, trades]) =>
        trades.map(trade => this.key(wallet, trade.signature))),
    );
    this.sendingBriefing = false;
    this.subs = new Map();
    this.queue = [];
    this.draining = false;
    this.pendingSellRetries = new Map();
    this.running = false;
    this.rpcUrls = [...new Set([config.rpcUrl, config.fallbackRpcUrl].filter(Boolean))];
    this.rpcIndex = 0;
    this.checkingRpcHealth = false;
    this.primaryHealthyChecks = 0;
    this.conn = this.createConnection();
    setBalanceConnection(this.conn);
    if (this.copytrade) {
      this.copytrade.setConnection(this.conn);
      this.copytrade.syncState(this.state);
      this.copytrade.onStateCommit = (changes) => {
        this.commitState(changes);
        return this.state;
      };
    }
    this.stats = { txs: 0, buys: 0, sells: 0, errors: 0, skipped: 0 };
  }

  createConnection(index = this.rpcIndex) {
    const rpcUrl = this.rpcUrls[index];
    const wsUrl = index === 0 ? config.wsUrl : config.fallbackWsUrl;
    return new Connection(rpcUrl, {
      commitment: 'confirmed',
      ...(wsUrl ? { wsEndpoint: wsUrl } : {}),
      disableRetryOnRateLimit: true,
    });
  }

  async removeSubscriptions(connection, subscriptions) {
    await Promise.all([...subscriptions.values()].map(id => connection.removeOnLogsListener(id).catch(() => {})));
  }

  switchRpc(index) {
    const previousConnection = this.conn;
    const previousSubscriptions = this.subs;
    const nextSubscriptions = new Map();
    let nextConnection;
    try {
      nextConnection = this.createConnection(index);
      for (const wallet of this.wallets) this.subscribe(wallet, nextConnection, nextSubscriptions);
    } catch (error) {
      void this.removeSubscriptions(nextConnection, nextSubscriptions);
      console.warn(`[rpc] Could not switch RPC: ${error.message}`);
      return false;
    }

    this.conn = nextConnection;
    this.subs = nextSubscriptions;
    this.rpcIndex = index;
    this.primaryHealthyChecks = 0;
    setBalanceConnection(this.conn);
    if (this.copytrade) this.copytrade.setConnection(this.conn);
    void this.removeSubscriptions(previousConnection, previousSubscriptions);
    return true;
  }

  failover(error, connection) {
    if (!this.running || this.rpcUrls.length < 2 || this.rpcIndex !== 0 || connection !== this.conn) {
      return false;
    }
    if (!this.switchRpc(1)) return false;
    console.warn(`[rpc] Primary RPC failed: ${error.message}. Using fallback RPC.`);
    return true;
  }

  async probePrimaryRpc() {
    const response = await fetch(this.rpcUrls[0], {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getSlot', params: [{ commitment: 'confirmed' }] }),
      signal: AbortSignal.timeout(RPC_HEALTH_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`Health probe returned HTTP ${response.status}`);

    const { error, result } = await response.json();
    if (error || !Number.isSafeInteger(result) || result < 0) {
      throw new Error(error?.message || 'Health probe returned an invalid slot');
    }
  }

  async checkRpcHealth() {
    if (!this.running || this.rpcUrls.length < 2 || this.checkingRpcHealth) return;
    this.checkingRpcHealth = true;
    const connection = this.conn;
    try {
      await this.probePrimaryRpc();
      if (!this.running || connection !== this.conn || this.rpcIndex === 0) return;

      this.primaryHealthyChecks++;
      if (this.primaryHealthyChecks >= PRIMARY_RECOVERY_CHECKS && this.switchRpc(0)) {
        console.log('[rpc] Primary RPC recovered. Switched back to primary RPC.');
      }
    } catch (error) {
      if (!this.running || connection !== this.conn) return;
      this.primaryHealthyChecks = 0;
      this.failover(error, connection);
    } finally {
      this.checkingRpcHealth = false;
    }
  }

  get wallets() {
    return listWallets();
  }

  key(wallet, signature) {
    return `${wallet}:${signature}`;
  }

  enqueue(wallet, signature, isBackfill = false) {
    if (!this.running) return;
    const k = this.key(wallet, signature);
    if (this.seen.has(k) || this.recorded.has(k) || this.queue.some(q => q.k === k)) return;
    this.queue.push({ k, wallet, signature, isBackfill, retryAt: 0 });
  }

  commitState(changes) {
    const next = { ...this.state, ...changes, lastUpdate: new Date().toISOString() };
    saveState(this.statePath, next);
    this.state = next;
    return next;
  }

  recordTransaction({ k, wallet, isBackfill }, events) {
    const seen = [...this.state.seen, k].slice(-5000);
    if (events.length) {
      const history = [...(this.state.trades[wallet] ?? []), ...events]
        .sort((a, b) => a.slot - b.slot || a.timestamp - b.timestamp);
      const pendingSells = { ...this.state.pendingSells };
      if (this.copytrade && !isBackfill) {
        for (const event of events) {
          if (event.type !== 'SELL' || !this.passesTradeFilter(event)) continue;
          const id = `${k}:${event.tokenMint}`;
          pendingSells[id] ??= { event, mode: this.copytrade.copyConfig.mode };
        }
      }
      this.commitState({
        seen,
        pendingSells,
        trades: { ...this.state.trades, [wallet]: history },
        positions: { ...this.state.positions, [wallet]: buildPositions(history) },
      });
      this.recorded.add(k);
    } else {
      this.commitState({ seen });
    }
    this.seen.add(k);
    if (this.seen.size > seen.length) this.seen.delete(this.seen.values().next().value);
  }

  async sendMorningBriefing() {
    if (!this.running || this.sendingBriefing || this.draining || this.queue.length) return;
    if (this.copytrade) {
      await this.copytrade.sendMorningPnlReport();
      return;
    }
    const day = briefingDay(new Date(), config.telegram.morningBriefingTime);
    if (!day) return;
    const sent = new Set(this.state.morningBriefing?.date === day.date
      ? this.state.morningBriefing.wallets : []);
    this.sendingBriefing = true;
    try {
      const reports = formatBriefings(this.state, this.wallets, day);
      for (const { address, html } of reports) {
        if (!this.running) break;
        if (sent.has(address) || !await sendHtml(html)) continue;
        sent.add(address);
        this.commitState({ morningBriefing: { date: day.date, wallets: [...sent] } });
      }
    } catch (error) {
      console.warn(`[briefing] ${error.message}`);
    } finally {
      this.sendingBriefing = false;
    }
  }

  async start() {
    const wallets = this.wallets;
    if (!wallets.length) throw new Error('Belum ada wallet. Tambahkan dulu: node src/cli.js add <address> <nama>');
    this.running = true;
    console.log(`[tracker] monitoring ${wallets.length} wallets via ${this.rpcUrls[this.rpcIndex]}`);
    for (const w of wallets) this.subscribe(w);
    this.timer = setInterval(() => this.drain(), 1500);
    this.reconcileTimer = setInterval(() => this.reconcile(), 90_000);
    this.rpcHealthTimer = setInterval(() => void this.checkRpcHealth(), RPC_HEALTH_INTERVAL_MS);
    void this.checkRpcHealth();
    await this.backfill();
    if (!this.running) return;
    this.briefingTimer = setInterval(() => void this.sendMorningBriefing(), 60_000);
  }

  subscribe(w, connection = this.conn, subscriptions = this.subs) {
    if (subscriptions.has(w.address)) return;
    const id = connection.onLogs(new PublicKey(w.address), (event) => {
      if (event.err) return;
      this.enqueue(w.address, event.signature);
    }, 'confirmed');
    subscriptions.set(w.address, id);
  }

  // Tangkap tx yang terlewat saat downtime/WS putus.
  async backfill() {
    const since = Date.now() - config.backfillMinutes * 60_000;
    const connection = this.conn;
    for (const w of this.wallets) {
      if (!this.running || connection !== this.conn) return;
      try {
        const sigs = await connection.getSignaturesForAddress(new PublicKey(w.address), { limit: 30 }, 'confirmed');
        if (!this.running || connection !== this.conn) return;
        for (const s of sigs.reverse()) {
          if (!s.blockTime || s.blockTime * 1000 < since) continue;
          if (s.err) continue;
          this.enqueue(w.address, s.signature, true);
        }
      } catch (e) {
        console.warn(`[backfill] ${w.name}: ${e.message}`);
      }
    }
  }

  async reconcile() {
    if (!this.running) return;
    const current = new Set(this.wallets.map(w => w.address));
    const subscriptions = this.subs;
    const removed = new Map();
    for (const [addr, id] of subscriptions) {
      if (current.has(addr)) continue;
      subscriptions.delete(addr);
      removed.set(addr, id);
      console.log(`[tracker] stop memantau ${addr.slice(0, 8)}`);
    }
    void this.removeSubscriptions(this.conn, removed);
    for (const w of this.wallets) this.subscribe(w);
    await this.backfill();
  }

  async processPendingSells() {
    if (!this.copytrade) return;
    const blockedMints = new Set();
    for (const [id, job] of Object.entries(this.state.pendingSells ?? {})) {
      if (!this.running) return;
      const { event, mode } = job;
      if (mode !== this.copytrade.copyConfig.mode || blockedMints.has(event.tokenMint)) continue;
      blockedMints.add(event.tokenMint);
      const retry = this.pendingSellRetries.get(id);
      if (retry?.at > Date.now()) continue;

      try {
        await this.copytrade.handleTradeEvent(event, {
          pendingSell: job,
          onSwapPrepared: (swap) => {
            this.commitState({ pendingSells: {
              ...this.state.pendingSells,
              [id]: { ...job, swap },
            } });
          },
        });
        const pendingSells = { ...this.state.pendingSells };
        delete pendingSells[id];
        this.commitState({ pendingSells });
        this.pendingSellRetries.delete(id);
        blockedMints.delete(event.tokenMint);
      } catch (error) {
        const attempts = (retry?.attempts ?? 0) + 1;
        const delay = Math.min(60_000, 5_000 * 2 ** Math.min(attempts - 1, 4));
        this.pendingSellRetries.set(id, { attempts, at: Date.now() + delay });
        console.warn(`[copytrade] Pending SELL ${id}: ${error.message}. Retrying in ${delay / 1000}s.`);
      }
    }
  }

  async drain() {
    if (this.draining || !this.running) return;
    this.draining = true;
    try {
      await this.processPendingSells();
      const count = this.queue.length;
      let processed = 0;
      for (let i = 0; i < count && processed < 15 && this.running; i++) {
        const item = this.queue.shift();
        if (this.seen.has(item.k) || this.recorded.has(item.k)) continue;
        if (item.retryAt > Date.now()) {
          this.queue.push(item);
          continue;
        }
        processed++;
        let events;
        const connection = this.conn;
        try {
          events = await this.readTrades(item, connection);
        } catch (error) {
          this.stats.errors++;
          const switched = connection !== this.conn;
          item.attempts = (item.attempts ?? 0) + 1;
          if (item.attempts < 3) {
            item.retryAt = Date.now() + (switched ? 0 : 5000 * item.attempts);
            this.queue.push(item);
          }
          console.warn(`[tx] ${item.signature.slice(0, 10)} failed: ${error.message}`);
          continue;
        }
        try {
          this.recordTransaction(item, events);
        } catch (error) {
          this.stats.errors++;
          item.retryAt = Date.now() + 5000;
          this.queue.push(item);
          console.error(`[state] ${error.message}`);
          continue;
        }
        for (const event of events) await this.reportTrade(event, { isBackfill: Boolean(item.isBackfill) });
        if (events.some(event => event.type === 'SELL')) await this.processPendingSells();
      }
    } finally {
      this.draining = false;
    }
  }

  async readTrades({ wallet, signature }, connection = this.conn) {
    let tx;
    try {
      tx = await connection.getTransaction(signature, {
        commitment: 'confirmed',
        maxSupportedTransactionVersion: 1,
      });
    } catch (error) {
      this.failover(error, connection);
      throw error;
    }
    if (!tx) throw new Error('Transaction unavailable');
    this.stats.txs++;
    if (!tx.meta || tx.meta.err || !tx.meta.preTokenBalances || !tx.meta.postTokenBalances) return [];

    const walletName = this.wallets.find(w => w.address === wallet)?.name || wallet.slice(0, 6);
    const solPrice = await solPriceUsd();
    const trades = identifyTrades(tx, wallet, solPrice);
    const timestamp = tx.blockTime == null ? Date.now() : tx.blockTime * 1000;
    const events = [];
    for (const trade of trades) {
      const meta = await tokenMeta(trade.tokenMint);
      events.push({
        ...trade,
        wallet,
        walletName,
        tokenSymbol: meta?.symbol || null,
        tokenName: meta?.name || tokenLabel(meta, trade.tokenMint),
        signature,
        slot: tx.slot,
        timestamp,
        datetime: new Date(timestamp).toLocaleString('en-US', { timeZone: 'UTC', timeZoneName: 'short' }),
      });
    }
    return events;
  }

  passesTradeFilter(event) {
    return !(config.minTradeUsd > 0 && (event.amountUsd ?? 0) < config.minTradeUsd);
  }

  async reportTrade(event, { isBackfill = false } = {}) {
    if (!this.passesTradeFilter(event)) {
      this.stats.skipped++;
      return;
    }
    if (event.type === 'BUY') this.stats.buys++;
    else this.stats.sells++;
    console.log(`[${event.type}] ${event.walletName} | ${event.tokenSymbol || event.tokenMint} | ${event.tokenAmount} | ${event.type === 'SELL' ? `${event.soldPercent?.toFixed(2)}% sold` : ''}`);
    if (config.notifyRawTrackerTrades) {
      await notifyTrade(event);
    }
    if (this.copytrade && event.type !== 'SELL') {
      if (event.type === 'BUY' && !isBackfill &&
          Object.values(this.state.pendingSells ?? {}).some(job => job.event.tokenMint === event.tokenMint)) {
        await this.copytrade.skipTrade(event, 'pending_sell', 'A SELL for this token is pending');
        return;
      }
      await this.copytrade.handleTradeEvent(event, { isBackfill }).catch((err) => {
        console.error(`[copytrade] error handling ${event.type} ${event.tokenMint}: ${err.message}`);
      });
    }
  }

  async stop() {
    this.running = false;
    clearInterval(this.timer);
    clearInterval(this.reconcileTimer);
    clearInterval(this.briefingTimer);
    clearInterval(this.rpcHealthTimer);
    const subscriptions = this.subs;
    this.subs = new Map();
    await this.removeSubscriptions(this.conn, subscriptions);
  }
}
