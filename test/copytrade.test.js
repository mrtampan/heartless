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
import { TradeTracker } from '../src/tracker.js';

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
    maxTokenAge: 1,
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

test('ignores backfill events and notifies Telegram when a target buy is below 0.1 SOL', async () => {
  const dir = makeTempDir();
  const { engine, notifications } = makeEngine(dir);

  const r1 = await engine.handleTradeEvent(makeBuyEvent(), { isBackfill: true });
  assert.equal(r1.action, 'SKIP');
  assert.equal(r1.reason, 'backfill');

  const r2 = await engine.handleTradeEvent(makeBuyEvent({ quoteAmount: 0.09 }));
  assert.equal(r2.action, 'SKIP');
  assert.equal(r2.reason, 'target_buy_below_0.1_sol');

  assert.equal(notifications.length, 1);
  assert.match(notifications[0], /COPYTRADE SKIP BUY TRENCH/);
  assert.match(notifications[0], /Target buy 0\.09 SOL &lt; minTargetBuySol 0\.1 SOL/);
});

test('enforces minTokenAge, maxTokenAge, minLiquiditySol, maxPosition, and gasReserve', async () => {
  const dir = makeTempDir();
  const { engine, notifications } = makeEngine(dir, {
    copyConfig: { maxPosition: 1, dryrunInitialSol: 0.2 },
    fetchTokenDetailsFn: async (mint) => {
      if (mint === 'TooYoung') return { mint, tokenAgeSeconds: 10, deploySol: 10 };
      if (mint === 'TooOld') return { mint, tokenAgeSeconds: 3601, deploySol: 10 };
      if (mint === 'LowDeploy') return { mint, tokenAgeSeconds: 120, deploySol: 2 };
      if (mint === 'UnknownAge') return { mint, tokenAgeSeconds: null, deploySol: 10 };
      return { mint, tokenAgeSeconds: 3600, deploySol: 10 };
    },
  });

  assert.equal((await engine.handleTradeEvent(makeBuyEvent({ tokenMint: 'TooYoung' }))).reason, 'min_token_age');
  assert.equal((await engine.handleTradeEvent(makeBuyEvent({ tokenMint: 'TooOld' }))).reason, 'max_token_age');
  assert.equal((await engine.handleTradeEvent(makeBuyEvent({ tokenMint: 'LowDeploy' }))).reason, 'min_liquidity_sol');

  engine.copyConfig.minTokenAge = 0;
  const unknownAge = await engine.handleTradeEvent(makeBuyEvent({ tokenMint: 'UnknownAge', tokenSymbol: 'NORUSH<&>' }));
  assert.equal(unknownAge.reason, 'max_token_age');
  assert.match(notifications.at(-1), /COPYTRADE SKIP BUY NORUSH&lt;&amp;&gt;/);
  assert.match(notifications.at(-1), /token age unavailable \(maxTokenAge=1h\)/);

  // A token exactly one hour old passes maxTokenAge=1.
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

test('buys on >= 0.1 SOL, fully exits on a partial target sell and persists the repeat-buy cooldown', async () => {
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

  const sell = await engine.handleTradeEvent({
    ...makeBuyEvent(),
    type: 'SELL',
    soldPercent: 50,
    soldAll: false,
    signature: 'sig-sell-1',
  });
  assert.equal(sell.action, 'SELL');
  assert.equal(sell.trade.tokenAmount, 1000);
  assert.equal(sell.trade.closed, true);
  assert.match(notifications[1], /FULL EXIT/);

  state = loadState(statePath);
  assert.equal(Object.keys(state.copytrade.openPositions).length, 0);
  assert.equal(state.copytrade.closedPositions.length, 1);
  assert.equal(state.copytrade.trades.length, 2);

  const restarted = makeEngine(dir).engine;
  const secondBuy = await restarted.handleTradeEvent(makeBuyEvent({ signature: 'sig-buy-2' }));
  assert.equal(secondBuy.action, 'BUY');
  assert.equal((await restarted.handleTradeEvent({
    ...makeBuyEvent(), type: 'SELL', signature: 'sig-sell-2',
  })).action, 'SELL');

  const afterSecondExit = makeEngine(dir).engine;
  assert.equal((await afterSecondExit.handleTradeEvent(makeBuyEvent())).reason, 'token_buy_cooldown');
  assert.equal((await afterSecondExit.handleTradeEvent(makeBuyEvent({ tokenMint: 'OtherMint' }))).action, 'BUY');

  const originalNow = Date.now;
  try {
    const expiresAt = secondBuy.trade.timestamp + 24 * 3_600_000;
    Date.now = () => expiresAt - 1;
    assert.equal((await afterSecondExit.handleTradeEvent(makeBuyEvent())).reason, 'token_buy_cooldown');
    Date.now = () => expiresAt;
    assert.equal((await afterSecondExit.handleTradeEvent(makeBuyEvent())).action, 'BUY');
  } finally {
    Date.now = originalNow;
  }

  lessons = loadLessons(lessonsPath);
  assert.equal(lessons.lessons[0].status, 'CLOSED');
  assert.equal(lessons.lessons[0].exits.length, 1);
  assert.equal(lessons.lessons[0].outcome, 'WIN');
});

test('uses the configured buy threshold and cooldown in hours', async () => {
  const { engine, notifications } = makeEngine(makeTempDir(), {
    copyConfig: {
      allowMultipleBuysPerToken: true,
      repeatBuyCooldownTriggerCount: 3,
      repeatBuyCooldownHours: 3,
    },
  });
  const buy = makeBuyEvent();
  const originalNow = Date.now;
  const firstBuyAt = originalNow();
  Date.now = () => firstBuyAt;
  try {
    assert.equal((await engine.handleTradeEvent(buy)).action, 'BUY');
    Date.now = () => firstBuyAt + 3_600_000;
    assert.equal((await engine.handleTradeEvent(makeBuyEvent({ signature: 'custom-buy-2' }))).action, 'BUY');
    Date.now = () => firstBuyAt + 2 * 3_600_000;
    const thirdBuy = await engine.handleTradeEvent(makeBuyEvent({ signature: 'custom-buy-3' }));
    assert.equal(thirdBuy.action, 'BUY');
    assert.equal((await engine.handleTradeEvent(buy)).reason, 'token_buy_cooldown');
    assert.match(notifications.at(-1), /3 hour\(s\) remaining/);
    const expiresAt = thirdBuy.trade.timestamp + 3 * 3_600_000;
    Date.now = () => expiresAt - 1;
    assert.equal((await engine.handleTradeEvent(buy)).reason, 'token_buy_cooldown');
    Date.now = () => expiresAt;
    assert.equal((await engine.handleTradeEvent(buy)).action, 'BUY');
  } finally {
    Date.now = originalNow;
  }
});

test('a target sell exits all copy-buys accumulated for the mint', async () => {
  const { engine, lessonsPath } = makeEngine(makeTempDir(), {
    copyConfig: { allowMultipleBuysPerToken: true },
  });
  const firstBuy = await engine.handleTradeEvent(makeBuyEvent());
  const secondBuy = await engine.handleTradeEvent(makeBuyEvent({ signature: 'second-buy' }));
  assert.equal(secondBuy.action, 'BUY');
  assert.equal(secondBuy.position.id, firstBuy.position.id);
  assert.equal(secondBuy.position.remainingTokens, 2000);

  const sell = await engine.handleTradeEvent({
    ...makeBuyEvent(),
    type: 'SELL',
    soldPercent: 1,
    signature: 'sell-all',
  });
  assert.equal(sell.trade.tokenAmount, 2000);
  assert.equal(sell.trade.closed, true);
  const [lesson] = loadLessons(lessonsPath).lessons;
  assert.equal(lesson.entry.tokensReceived, 2000);
  assert.equal(lesson.status, 'CLOSED');
});

test('retries the remaining tokens after recovering a legacy partial sell', async () => {
  const dir = makeTempDir();
  const pendingSell = { mode: 'dryrun', swap: { signature: 'old-partial-swap' } };
  const event = { ...makeBuyEvent(), type: 'SELL', soldPercent: 25, signature: 'old-signal' };
  const { engine, statePath } = makeEngine(dir, {
    executeSellFn: async ({ tokenAmount, preparedSwap, legacyTokenAmount }) => {
      assert.equal(tokenAmount, preparedSwap ? 1000 : 750);
      if (!preparedSwap) throw new Error('quote temporarily unavailable');
      assert.equal(legacyTokenAmount, 250);
      return { tokensSold: legacyTokenAmount, txSignature: preparedSwap.signature, solReceived: 0.05 };
    },
  });

  await engine.handleTradeEvent(makeBuyEvent());
  await assert.rejects(engine.handleTradeEvent(event, { pendingSell }), /quote temporarily unavailable/);
  const state = loadState(statePath).copytrade;
  assert.equal(state.openPositions[event.tokenMint].remainingTokens, 750);
  assert.equal(state.closedPositions.length, 0);

  const restarted = makeEngine(dir, {
    executeSellFn: async ({ tokenAmount, preparedSwap }) => {
      assert.equal(preparedSwap, undefined);
      assert.equal(tokenAmount, 750);
      return { tokensSold: tokenAmount, txSignature: 'remainder-swap', solReceived: 0.15 };
    },
  }).engine;
  const result = await restarted.handleTradeEvent(event, { pendingSell });
  assert.equal(result.position.totalSoldTokens, 1000);
  assert.equal(result.trade.closed, true);
  assert.equal((await restarted.handleTradeEvent(makeBuyEvent({ signature: 'buy-after-recovery' }))).action, 'BUY');
  assert.equal((await restarted.handleTradeEvent(event, { pendingSell })).reason, 'sell_already_recorded');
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
    return new Response(JSON.stringify({ swapTransaction, lastValidBlockHeight: 100 }));
  };

  try {
    const { engine, statePath } = makeEngine(makeTempDir(), {
      copyConfig: { mode: 'live', repeatBuyCooldownEnabled: false, repeatBuyCooldownTriggerCount: 1 },
      keypair,
      executeSellFn: executeSellSwap,
    });
    engine.setConnection({
      getBalance: async () => 1e9,
      sendRawTransaction: async () => `sell-signature-${++broadcasts}`,
      confirmTransaction: async (strategy) => {
        assert.equal(strategy.blockhash, blockhash);
        assert.equal(strategy.lastValidBlockHeight, 100);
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

test('pending SELL survives restart, recovers a landed swap and applies it once', async () => {
  const dir = makeTempDir();
  const keypair = Keypair.generate();
  const blockhash = Keypair.generate().publicKey.toBase58();
  const tx = new VersionedTransaction(new TransactionMessage({
    payerKey: keypair.publicKey,
    recentBlockhash: blockhash,
    instructions: [],
  }).compileToV0Message());
  const swapTransaction = Buffer.from(tx.serialize()).toString('base64');

  const originalFetch = globalThis.fetch;
  const broadcasts = [];
  let quoteUnavailable = true;
  let quotes = 0;
  globalThis.fetch = async (url) => {
    if (new URL(url).pathname.endsWith('/quote')) {
      quotes++;
      if (quoteUnavailable) return new Response('temporary outage', { status: 503 });
      return new Response(JSON.stringify({ outAmount: '100000000' }));
    }
    return new Response(JSON.stringify({ swapTransaction, lastValidBlockHeight: 100 }));
  };

  const { engine, statePath } = makeEngine(dir, {
    copyConfig: { mode: 'live' }, keypair, executeSellFn: executeSellSwap,
  });
  const event = { ...makeBuyEvent(), type: 'SELL', signature: 'durable-sell', slot: 2, soldAll: true, amountUsd: 1000 };
  const id = `${event.wallet}:${event.signature}:${event.tokenMint}`;

  function makeTracker(copytrade) {
    const tracker = new TradeTracker({ copytrade, statePath });
    tracker.running = true;
    copytrade.setConnection({
      getBalance: async () => 1e9,
      getSlot: async () => 80,
      sendRawTransaction: async (bytes) => {
        const persisted = loadState(statePath).pendingSells[id].swap;
        assert.equal(Buffer.from(bytes).toString('base64'), persisted.transaction);
        broadcasts.push(persisted.signature);
      },
      confirmTransaction: async ({ signature, blockhash: usedBlockhash, lastValidBlockHeight }) => {
        assert.equal(signature, broadcasts.at(-1));
        assert.equal(usedBlockhash, blockhash);
        assert.equal(lastValidBlockHeight, 100);
        throw new Error('RPC confirmation timed out');
      },
      getSignatureStatuses: async (signatures, options) => {
        assert.deepEqual(signatures, [broadcasts[0]]);
        assert.equal(options.searchTransactionHistory, true);
        return { value: [{ confirmationStatus: 'finalized', err: null }] };
      },
      getTransaction: async () => null,
    });
    return tracker;
  }

  function restart() {
    return makeTracker(makeEngine(dir, {
      copyConfig: { mode: 'live' }, keypair, executeSellFn: executeSellSwap,
    }).engine);
  }

  try {
    const tracker = makeTracker(engine);
    assert.equal((await engine.handleTradeEvent(makeBuyEvent())).action, 'BUY');
    const originalMinTradeUsd = config.minTradeUsd;
    try {
      config.minTradeUsd = event.amountUsd + 1;
      tracker.recordTransaction({ k: tracker.key(event.wallet, event.signature), wallet: event.wallet }, [event]);
    } finally {
      config.minTradeUsd = originalMinTradeUsd;
    }
    assert.ok(loadState(statePath).pendingSells[id]);
    assert.ok(loadState(statePath).seen.includes(tracker.key(event.wallet, event.signature)));

    const afterCrashBeforeSell = restart();
    await afterCrashBeforeSell.drain();
    assert.equal(quotes, 2);
    assert.equal(broadcasts.length, 0);
    assert.ok(loadState(statePath).pendingSells[id]);

    quoteUnavailable = false;
    const afterQuoteFailure = restart();
    await afterQuoteFailure.drain();
    assert.equal(quotes, 3);
    assert.equal(broadcasts.length, 1);
    const job = loadState(statePath).pendingSells[id];
    assert.equal(job.swap.signature, broadcasts[0]);

    await restart().drain();
    let state = loadState(statePath);
    assert.equal(state.pendingSells[id], undefined);
    assert.equal(state.copytrade.closedPositions.length, 1);
    assert.equal(state.copytrade.trades.filter(trade => trade.type === 'SELL').length, 1);

    const cleanupInterrupted = restart();
    cleanupInterrupted.commitState({ pendingSells: { [id]: job } });
    await restart().drain();
    state = loadState(statePath);
    assert.equal(state.pendingSells[id], undefined);
    assert.equal(state.copytrade.trades.filter(trade => trade.type === 'SELL').length, 1);
    assert.equal(broadcasts.length, 1);
    assert.equal(quotes, 3);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('SELL recovery reuses the signature until expiry and waits if RPC history is missing', async () => {
  const keypair = Keypair.generate();
  const payloads = [100, 200].map(lastValidBlockHeight => {
    const tx = new VersionedTransaction(new TransactionMessage({
      payerKey: keypair.publicKey,
      recentBlockhash: Keypair.generate().publicKey.toBase58(),
      instructions: [],
    }).compileToV0Message());
    return { swapTransaction: Buffer.from(tx.serialize()).toString('base64'), lastValidBlockHeight };
  });
  const originalFetch = globalThis.fetch;
  let builds = 0;
  globalThis.fetch = async (url) => new Response(JSON.stringify(
    new URL(url).pathname.endsWith('/quote') ? { outAmount: '100000000' } : payloads[builds++],
  ));

  const broadcasts = [];
  let swap;
  let height = 99;
  let firstSlot = 79;
  let canConfirm = false;
  const options = {
    mode: 'live',
    keypair,
    tokenMint: config.usdcMint,
    tokenAmount: 1,
    slippageBps: 500,
    onSwapPrepared: prepared => { swap = prepared; },
    connection: {
      getSlot: async () => 80,
      getSignatureStatuses: async () => ({ value: [null] }),
      getBlockHeight: async () => height,
      getFirstAvailableBlock: async () => firstSlot,
      getTransaction: async () => null,
      sendRawTransaction: async bytes => { broadcasts.push(Buffer.from(bytes).toString('base64')); },
      confirmTransaction: async () => {
        if (!canConfirm) throw new Error('confirmation unavailable');
        return { value: { err: null } };
      },
    },
  };

  try {
    await assert.rejects(executeSellSwap(options), /confirmation unavailable/);
    const original = swap;
    await assert.rejects(executeSellSwap({ ...options, preparedSwap: swap }), /confirmation unavailable/);
    assert.deepEqual(broadcasts, [original.transaction, original.transaction]);
    assert.equal(builds, 1);

    height = 101;
    firstSlot = 90;
    await assert.rejects(executeSellSwap({ ...options, preparedSwap: swap }), /RPC history cannot establish/);
    assert.equal(builds, 1);
    assert.equal(broadcasts.length, 2);

    firstSlot = 79;
    canConfirm = true;
    const result = await executeSellSwap({ ...options, preparedSwap: swap });
    assert.equal(builds, 2);
    assert.notEqual(result.txSignature, original.signature);
    assert.deepEqual(broadcasts, [original.transaction, original.transaction, swap.transaction]);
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
  const { engine: liveEngine, notifications } = makeEngine(dir, {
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
  });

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
  assert.match(notifications[0], /COPYTRADE SKIP SELL TRENCH/);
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
