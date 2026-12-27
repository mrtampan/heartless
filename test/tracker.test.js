import assert from 'node:assert/strict';
import test from 'node:test';
import { TradeTracker } from '../src/tracker.js';

function makeConnection() {
  const connection = {
    listeners: new Map(),
    onLogs(address, callback) {
      const id = this.listeners.size + 1;
      this.listeners.set(id, callback);
      return id;
    },
    async removeOnLogsListener(id) {
      this.listeners.delete(id);
    },
  };
  return connection;
}

function makeTracker() {
  const connections = [];
  const copytradeConnections = [];
  const wallet = { address: '11111111111111111111111111111111', name: 'Tracked wallet' };
  const tracker = Object.create(TradeTracker.prototype);
  Object.assign(tracker, {
    copytrade: { setConnection: connection => copytradeConnections.push(connection) },
    rpcUrls: ['http://primary.invalid', 'http://fallback.invalid'],
    rpcIndex: 0,
    running: true,
    subs: new Map(),
    queue: [],
    seen: new Set(),
    recorded: new Set(),
    primaryHealthyChecks: 0,
    createConnection(index) {
      const connection = makeConnection();
      connections.push({ index, connection });
      return connection;
    },
  });
  Object.defineProperty(tracker, 'wallets', { value: [wallet] });
  tracker.conn = tracker.createConnection(0);
  tracker.subscribe(wallet);
  return { tracker, connections, copytradeConnections };
}

test('health probes move monitoring to fallback and restore primary after two consecutive successes', async () => {
  const { tracker, connections, copytradeConnections } = makeTracker();
  const originalFetch = globalThis.fetch;
  const results = [
    new Response('', { status: 503 }),
    new Response(JSON.stringify({ result: 100 })),
    new Response(JSON.stringify({ error: { message: 'Node is behind' } })),
    new Response(JSON.stringify({ result: 101 })),
    new Response(JSON.stringify({ result: 102 })),
  ];
  globalThis.fetch = async (url, options) => {
    assert.equal(url, tracker.rpcUrls[0]);
    assert.equal(JSON.parse(options.body).method, 'getSlot');
    assert.ok(options.signal instanceof AbortSignal);
    return results.shift();
  };

  try {
    tracker.queue.push({ k: 'existing' });
    await tracker.checkRpcHealth();
    assert.equal(tracker.rpcIndex, 1);
    assert.equal(connections[0].connection.listeners.size, 0);
    assert.equal(tracker.conn.listeners.size, 1);
    assert.equal(copytradeConnections.at(-1), tracker.conn);

    for (let check = 0; check < 3; check++) {
      await tracker.checkRpcHealth();
      assert.equal(tracker.rpcIndex, 1);
    }

    await tracker.checkRpcHealth();
    assert.deepEqual(connections.map(({ index }) => index), [0, 1, 0]);
    assert.equal(tracker.rpcIndex, 0);
    assert.equal(connections[1].connection.listeners.size, 0);
    assert.equal(tracker.conn.listeners.size, 1);
    assert.equal(copytradeConnections.at(-1), tracker.conn);
    assert.equal(tracker.queue[0].k, 'existing');
    tracker.conn.listeners.get(1)({ signature: 'new-signal' });
    assert.equal(tracker.queue[1].signature, 'new-signal');
  } finally {
    globalThis.fetch = originalFetch;
    await tracker.stop();
  }
});

test('an RPC transaction error switches connections while a missing transaction does not', async () => {
  const { tracker, connections } = makeTracker();
  const primary = tracker.conn;
  const item = { signature: 'signature', wallet: tracker.wallets[0].address };
  primary.getTransaction = async () => null;
  await assert.rejects(tracker.readTrades(item), /Transaction unavailable/);
  assert.equal(tracker.conn, primary);

  primary.getTransaction = async () => { throw new Error('RPC rate limited'); };
  await assert.rejects(tracker.readTrades(item), /RPC rate limited/);
  assert.equal(tracker.rpcIndex, 1);

  tracker.probePrimaryRpc = async () => {};
  await tracker.checkRpcHealth();
  await tracker.checkRpcHealth();
  await assert.rejects(tracker.readTrades(item, primary), /RPC rate limited/);
  assert.deepEqual(connections.map(({ index }) => index), [0, 1, 0]);
  await tracker.stop();
});

test('a health result arriving during shutdown does not restore subscriptions', async () => {
  const { tracker, connections } = makeTracker();
  assert.equal(tracker.failover(new Error('offline'), tracker.conn), true);
  tracker.primaryHealthyChecks = 1;
  let resolveProbe;
  tracker.probePrimaryRpc = () => new Promise(resolve => { resolveProbe = resolve; });

  const pending = tracker.checkRpcHealth();
  await tracker.stop();
  resolveProbe();
  await pending;

  assert.deepEqual(connections.map(({ index }) => index), [0, 1]);
  assert.equal(tracker.conn.listeners.size, 0);
});
