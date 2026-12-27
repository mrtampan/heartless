import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Keypair, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { CopytradeEngine } from '../src/copytrade.js';
import { loadState } from '../src/monitoring.js';
import { loadLessons } from '../src/lessons.js';
import { config } from '../src/config.js';
import { executeSellSwap } from '../src/swap.js';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'copytrade-test-'));
}

function makeEngine(dir, overrides = {}) {
  const notifications = [];
  const statePath = path.join(dir, 'state.json');
  const lessonsPath = path.join(dir, 'lesson.json');
  const copyConfig = {
    mode: 'dryrun',
    maxPosition: 2,
    minTokenAge: 30,
    maxTokenAge: 3600,
    minLiquiditySol: 5,
    minSolToOpen: 0.1,
    gasReserve: 0.05,
    minTargetBuySol: 0.1,
    buyAmountSol: 0.1,
    slippageBps: 500,
    dryrunInitialSol: 1.0,
    allowMultipleBuysPerToken: false,
    ...(overrides.copyConfig || {}),
  };

  const tokenInfoDefault = {
    mint: 'Mint111111111111111111111111111111111111111',
    symbol: 'TRENCH',
    name: 'Trench Token',
    dexId: 'pumpfun',
    pairAddress: 'Pair111',
    tokenAgeSeconds: 120,
    deploySol: 15,
    liquidityUsd: 4500,
    marketCap: 25000,
    priceUsd: 0.00025,
    priceNative: 0.00000166,
  };

  const engine = new CopytradeEngine({
    copyConfig,
    keypair: overrides.keypair,
    morningTime: '08:10',
    statePath,
    lessonsPath,
    solPriceFn: async () => 150,
    fetchTokenDetailsFn: overrides.fetchTokenDetailsFn || (async (mint) => ({ ...tokenInfoDefault, mint })),
    executeBuyFn: overrides.executeBuyFn || (async ({ solAmount, tokenMint }) => ({
      ok: true,
      simulated: true,
      txSignature: `dryrun-buy-${tokenMint.slice(0, 6)}`,
      solSpent: solAmount,
      tokensReceived: 1000,
      decimals: 6,
      feeSol: 0.000005,
    })),
    executeSellFn: overrides.executeSellFn || (async ({ tokenAmount, tokenMint }) => ({
      ok: true,
      simulated: true,
      txSignature: `dryrun-sell-${tokenMint.slice(0, 6)}`,
      tokensSold: tokenAmount,
      solReceived: tokenAmount === 1000 ? 0.2 : 0.1,
      feeSol: 0.000005,
    })),
    notifyFn: async (html) => {
      notifications.push(html);
      return { message_id: notifications.length };
    },
  });

  return { engine, notifications, statePath, lessonsPath };
}

function makeBuyEvent(overrides = {}) {
  return {
    type: 'BUY',
    tokenMint: 'Mint111111111111111111111111111111111111111',
    tokenSymbol: 'TRENCH',
    tokenName: 'Trench Token',
    tokenAmount: 5000,
    quoteAmount: 0.25,
    quoteSymbol: 'SOL',
    wallet: 'Wallet1111111111111111111111111111111111111',
    walletName: 'Whale 1',
    signature: 'sig-buy-1',
    timestamp: Date.now(),
    ...overrides,
  };
}

test('disables raw solana-trade-tracker notifications by default and sets 08:10 morning report', () => {
  assert.equal(config.notifyRawTrackerTrades, false);
  assert.equal(config.telegram.morningBriefingTime, '08:10');
});

test('ignores backfill events and target buys below 0.1 SOL', async () => {
  const dir = makeTempDir();
  const { engine, notifications } = makeEngine(dir);

  const r1 = await engine.handleTradeEvent(makeBuyEvent(), { isBackfill: true });
  assert.equal(r1.action, 'SKIP');
  assert.equal(r1.reason, 'backfill');

  const r2 = await engine.handleTradeEvent(makeBuyEvent({ quoteAmount: 0.09 }));
  assert.equal(r2.action, 'SKIP');
  assert.equal(r2.reason, 'target_buy_below_0.1_sol');

  assert.equal(notifications.length, 0);
});

test('enforces minTokenAge, maxTokenAge, minLiquiditySol, maxPosition, and gasReserve', async () => {
  const dir = makeTempDir();
  const { engine } = makeEngine(dir, {
    copyConfig: { maxPosition: 1, dryrunInitialSol: 0.2 },
    fetchTokenDetailsFn: async (mint) => {
      if (mint === 'TooYoung') return { mint, tokenAgeSeconds: 10, deploySol: 10 };
      if (mint === 'TooOld') return { mint, tokenAgeSeconds: 5000, deploySol: 10 };
      if (mint === 'LowDeploy') return { mint, tokenAgeSeconds: 120, deploySol: 2 };
      return { mint, tokenAgeSeconds: 120, deploySol: 10 };
    },
  });

  assert.equal((await engine.handleTradeEvent(makeBuyEvent({ tokenMint: 'TooYoung' }))).reason, 'min_token_age');
  assert.equal((await engine.handleTradeEvent(makeBuyEvent({ tokenMint: 'TooOld' }))).reason, 'max_token_age');
  assert.equal((await engine.handleTradeEvent(makeBuyEvent({ tokenMint: 'LowDeploy' }))).reason, 'min_liquidity_sol');

  // Valid buy succeeds (balance 0.2 -> ~0.1 left, openPositions = 1)
  const okBuy = await engine.handleTradeEvent(makeBuyEvent({ tokenMint: 'ValidMint1' }));
  assert.equal(okBuy.action, 'BUY');

  // Second buy blocked by maxPosition = 1
  const blockedMax = await engine.handleTradeEvent(makeBuyEvent({ tokenMint: 'ValidMint2' }));
  assert.equal(blockedMax.reason, 'max_position_reached');

  // Even with maxPosition = 5, insufficient SOL above gasReserve (0.1 - 0.05 = 0.05 < 0.1) blocks buy
  engine.copyConfig.maxPosition = 5;
  const blockedGas = await engine.handleTradeEvent(makeBuyEvent({ tokenMint: 'ValidMint2' }));
  assert.equal(blockedGas.reason, 'insufficient_sol');
});

test('buys on >= 0.1 SOL, sells proportionally, and persists state.json + lesson.json', async () => {
  const dir = makeTempDir();
  const { engine, notifications, statePath, lessonsPath } = makeEngine(dir);

  // 1. Copytrade BUY
  const buyRes = await engine.handleTradeEvent(makeBuyEvent({ quoteAmount: 0.1 }));
  assert.equal(buyRes.action, 'BUY');
  assert.equal(notifications.length, 1);
  assert.match(notifications[0], /\[DRYRUN\] COPYTRADE BUY TRENCH/);

  let state = loadState(statePath);
  assert.ok(state.copytrade.openPositions[buyRes.position.tokenMint]);
  assert.equal(state.copytrade.trades.length, 1);

  let lessons = loadLessons(lessonsPath);
  assert.equal(lessons.lessons.length, 1);
  assert.equal(lessons.lessons[0].status, 'OPEN');
  assert.equal(lessons.lessons[0].tokenSnapshot.deploySol, 15);
  assert.equal(lessons.lessons[0].tokenSnapshot.tokenAgeSeconds, 120);

  // 2. Partial SELL (50%)
  const sell50 = await engine.handleTradeEvent({
    type: 'SELL',
    tokenMint: buyRes.position.tokenMint,
    tokenSymbol: 'TRENCH',
    soldPercent: 50,
    soldAll: false,
    wallet: 'Wallet1111111111111111111111111111111111111',
    walletName: 'Whale 1',
    signature: 'sig-sell-1',
    timestamp: Date.now(),
  });
  assert.equal(sell50.action, 'SELL');
  assert.equal(sell50.trade.tokenAmount, 500);
  assert.equal(sell50.trade.closed, false);
  assert.equal(notifications.length, 2);
  assert.match(notifications[1], /Sold Portion: 50\.00%/);

  // 3. Full SELL (100% of remaining)
  const sell100 = await engine.handleTradeEvent({
    type: 'SELL',
    tokenMint: buyRes.position.tokenMint,
    tokenSymbol: 'TRENCH',
    soldPercent: 100,
    soldAll: true,
    wallet: 'Wallet1111111111111111111111111111111111111',
    walletName: 'Whale 1',
    signature: 'sig-sell-2',
    timestamp: Date.now(),
  });
  assert.equal(sell100.action, 'SELL');
  assert.equal(sell100.trade.tokenAmount, 500);
  assert.equal(sell100.trade.closed, true);
  assert.equal(notifications.length, 3);
  assert.match(notifications[2], /FULL EXIT/);

  state = loadState(statePath);
  assert.equal(Object.keys(state.copytrade.openPositions).length, 0);
  assert.equal(state.copytrade.closedPositions.length, 1);
  assert.equal(state.copytrade.trades.length, 3);

  lessons = loadLessons(lessonsPath);
  assert.equal(lessons.lessons[0].status, 'CLOSED');
  assert.equal(lessons.lessons[0].exits.length, 2);
  assert.equal(lessons.lessons[0].outcome, 'WIN');
});

test('live SELL retries temporary Jupiter preparation failures without resending after broadcast', async () => {
  const keypair = Keypair.generate();
  const blockhash = Keypair.generate().publicKey.toBase58();
  const transaction = new VersionedTransaction(new TransactionMessage({
    payerKey: keypair.publicKey,
    recentBlockhash: blockhash,
    instructions: [],
  }).compileToV0Message());
  const swapTransaction = Buffer.from(transaction.serialize()).toString('base64');

  const originalFetch = globalThis.fetch;
  let quoteCalls = 0;
  let buildCalls = 0;
  let broadcasts = 0;
  let confirmError;
  let quoteStatus = 200;
  globalThis.fetch = async (url) => {
    const endpoint = new URL(url).pathname;
    if (endpoint.endsWith('/quote')) {
      quoteCalls++;
      if (quoteCalls === 1) return new Response('temporarily unavailable', { status: 503 });
      if (quoteStatus !== 200) return new Response('invalid quote', { status: quoteStatus });
      return new Response(JSON.stringify({ outAmount: '100000000' }));
    }
    assert.ok(endpoint.endsWith('/swap'));
    buildCalls++;
    if (buildCalls === 1) throw new DOMException('request timed out', 'TimeoutError');
    return new Response(JSON.stringify({ swapTransaction }));
  };

  try {
    const { engine, statePath } = makeEngine(makeTempDir(), {
      copyConfig: { mode: 'live' },
      keypair,
      executeSellFn: executeSellSwap,
    });
    engine.setConnection({
      getBalance: async () => 1e9,
      getLatestBlockhash: async () => ({ blockhash, lastValidBlockHeight: 100 }),
      sendRawTransaction: async () => `sell-signature-${++broadcasts}`,
      confirmTransaction: async () => {
        if (confirmError) throw confirmError;
        return { value: { err: null } };
      },
      getTransaction: async () => null,
    });
    const buy = makeBuyEvent();
    assert.equal((await engine.handleTradeEvent(buy)).action, 'BUY');
    const sell = { ...buy, type: 'SELL', signature: 'sig-sell-retry', soldAll: true };
    assert.equal((await engine.handleTradeEvent(sell)).action, 'SELL');
    assert.equal(quoteCalls, 2);
    assert.equal(buildCalls, 2);
    assert.equal(broadcasts, 1);
    assert.equal(loadState(statePath).copytrade.closedPositions.length, 1);

    assert.equal((await engine.handleTradeEvent(buy)).action, 'BUY');
    quoteStatus = 400;
    await assert.rejects(
      engine.handleTradeEvent({ ...sell, signature: 'sig-sell-invalid' }),
      /Jupiter quote failed \(400\)/,
    );
    assert.equal(quoteCalls, 3);
    assert.equal(broadcasts, 1);

    quoteStatus = 200;
    confirmError = new Error('confirmation timed out');
    await assert.rejects(
      engine.handleTradeEvent({ ...sell, signature: 'sig-sell-timeout' }),
      confirmError,
    );
    assert.equal(quoteCalls, 4);
    assert.equal(buildCalls, 3);
    assert.equal(broadcasts, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('does not sell positions opened in another mode', async () => {
  const dir = makeTempDir();
  const dryEngine = makeEngine(dir).engine;
  const buy = await dryEngine.handleTradeEvent(makeBuyEvent());
  assert.equal(buy.action, 'BUY');

  let sellCalled = false;
  const liveEngine = makeEngine(dir, {
    copyConfig: { mode: 'live' },
    executeSellFn: async ({ tokenAmount, tokenMint }) => {
      sellCalled = true;
      return {
        ok: true,
        simulated: false,
        txSignature: `live-sell-${tokenMint.slice(0, 6)}`,
        tokensSold: tokenAmount,
        solReceived: 0.2,
        feeSol: 0.000005,
      };
    },
  }).engine;

  const sell = await liveEngine.handleTradeEvent({
    type: 'SELL',
    tokenMint: buy.position.tokenMint,
    tokenSymbol: 'TRENCH',
    soldPercent: 100,
    soldAll: true,
    wallet: 'Wallet1111111111111111111111111111111111111',
    walletName: 'Whale 1',
    signature: 'sig-live-sell',
    timestamp: Date.now(),
  });

  assert.equal(sell.action, 'SKIP');
  assert.equal(sell.reason, 'mode_mismatch');
  assert.equal(sellCalled, false);
  assert.equal(liveEngine.getStatusSummary().openCount, 0);
  assert.equal(dryEngine.getStatusSummary().openCount, 1);
});

test('sends morning PnL report at 08:10 WIB and skips before 08:10', async () => {
  const dir = makeTempDir();
  const { engine, notifications } = makeEngine(dir);

  // 08:09 WIB -> should not send
  const before = new Date('2026-12-27T08:09:00+07:00');
  const rBefore = await engine.sendMorningPnlReport({ now: before });
  assert.equal(rBefore.sent, false);
  assert.equal(rBefore.reason, 'before_schedule');

  // 08:10 WIB -> sends
  const at810 = new Date('2026-12-27T08:10:00+07:00');
  const rAt = await engine.sendMorningPnlReport({ now: at810 });
  assert.equal(rAt.sent, true);
  assert.equal(rAt.date, '2026-12-26');
  assert.equal(notifications.length, 1);
  assert.match(notifications[0], /Morning Report PnL \| 2026-12-26 WIB/);

  // Calling again same day -> already_sent
  const rDup = await engine.sendMorningPnlReport({ now: at810 });
  assert.equal(rDup.sent, false);
  assert.equal(rDup.reason, 'already_sent');
});
