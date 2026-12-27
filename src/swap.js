import { setTimeout as delay } from 'node:timers/promises';
import { Keypair, PublicKey, VersionedTransaction } from '@solana/web3.js';
import bs58 from 'bs58';
import { config } from './config.js';
import { rawToUi } from './price.js';
import { walletTokenDeltas } from './trade.js';

const JUP_SWAP_BASE = 'https://api.jup.ag/swap/v1';

export function loadKeypair(privateKeyStr = config.privateKey) {
  if (!privateKeyStr) return null;
  const trimmed = String(privateKeyStr).trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('[')) {
    const bytes = Uint8Array.from(JSON.parse(trimmed));
    return Keypair.fromSecretKey(bytes);
  }
  return Keypair.fromSecretKey(bs58.decode(trimmed));
}

function jupHeaders() {
  const headers = { 'Content-Type': 'application/json' };
  if (config.jupiterApiKey) headers['x-api-key'] = config.jupiterApiKey;
  return headers;
}

async function fetchJupiter(url, options, timeoutMs, retryTransient) {
  const fetchOnce = () => fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
  if (!retryTransient) return fetchOnce();

  try {
    const response = await fetchOnce();
    if (response.status !== 408 && response.status !== 429 && response.status < 500) {
      return response;
    }
    await response.body?.cancel().catch(() => {});
  } catch (error) {
    if (!(error instanceof TypeError) && error.name !== 'TimeoutError') throw error;
  }

  await delay(1000);
  return fetchOnce();
}

export async function fetchJupiterQuote({ inputMint, outputMint, amountRaw, slippageBps }, { retryTransient = false } = {}) {
  const params = new URLSearchParams({
    inputMint,
    outputMint,
    amount: String(amountRaw),
    slippageBps: String(slippageBps),
  });
  const res = await fetchJupiter(`${JUP_SWAP_BASE}/quote?${params.toString()}`, {
    headers: jupHeaders(),
  }, 10_000, retryTransient);
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Jupiter quote failed (${res.status}): ${text.slice(0, 160)}`);
  }
  return res.json();
}

export async function getTokenDecimals(connection, mint, fallback = 6) {
  if (!connection) return fallback;
  try {
    const info = await connection.getParsedAccountInfo(new PublicKey(mint), 'confirmed');
    const dec = info?.value?.data?.parsed?.info?.decimals;
    if (Number.isInteger(dec)) return dec;
  } catch { /* fallback */ }
  return fallback;
}

export async function getLiveSolBalance(connection, keypair) {
  if (!connection || !keypair) throw new Error('Connection and keypair are required for live balance');
  const lamports = await connection.getBalance(keypair.publicKey, 'confirmed');
  return lamports / 1e9;
}

export async function executeJupiterSwap({ connection, keypair, quoteResponse, retryBuild = false }) {
  const res = await fetchJupiter(`${JUP_SWAP_BASE}/swap`, {
    method: 'POST',
    headers: jupHeaders(),
    body: JSON.stringify({
      quoteResponse,
      userPublicKey: keypair.publicKey.toBase58(),
      wrapAndUnwrapSol: true,
      dynamicComputeUnitLimit: true,
      prioritizationFeeLamports: 'auto',
    }),
  }, 15_000, retryBuild);
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Jupiter swap build failed (${res.status}): ${text.slice(0, 160)}`);
  }
  const { swapTransaction } = await res.json();
  if (!swapTransaction) throw new Error('Missing swapTransaction from Jupiter');

  const latest = await connection.getLatestBlockhash('confirmed');
  const tx = VersionedTransaction.deserialize(Buffer.from(swapTransaction, 'base64'));
  tx.sign([keypair]);

  const signature = await connection.sendRawTransaction(tx.serialize(), {
    skipPreflight: false,
    maxRetries: 3,
  });

  const confirmation = await connection.confirmTransaction(
    { signature, blockhash: latest.blockhash, lastValidBlockHeight: latest.lastValidBlockHeight },
    'confirmed',
  );
  if (confirmation?.value?.err) {
    throw new Error(`Swap tx failed on-chain: ${JSON.stringify(confirmation.value.err)}`);
  }
  return signature;
}

async function readWalletDeltas(connection, signature, wallet) {
  try {
    const tx = await connection.getTransaction(signature, {
      commitment: 'confirmed',
      maxSupportedTransactionVersion: 1,
    });
    return tx ? walletTokenDeltas(tx, wallet) : null;
  } catch {
    return null;
  }
}

export async function executeBuySwap({
  mode,
  connection,
  keypair,
  tokenMint,
  solAmount,
  slippageBps,
  tokenInfo,
  sourceEvent,
}) {
  const lamports = BigInt(Math.round(solAmount * 1e9));
  if (lamports <= 0n) throw new Error('Invalid buy SOL amount');

  if (mode === 'dryrun') {
    const decimals = await getTokenDecimals(connection, tokenMint, 6);
    let tokensReceived = 0;
    try {
      const quote = await fetchJupiterQuote({
        inputMint: config.solMint,
        outputMint: tokenMint,
        amountRaw: lamports.toString(),
        slippageBps,
      });
      if (quote?.outAmount) {
        tokensReceived = rawToUi(BigInt(quote.outAmount), decimals);
      }
    } catch { /* fallback to market price / source ratio */ }

    if (tokensReceived <= 0 && tokenInfo?.priceNative > 0) {
      tokensReceived = solAmount / tokenInfo.priceNative;
    }
    if (tokensReceived <= 0 && sourceEvent?.tokenAmount > 0 && sourceEvent?.quoteAmount > 0) {
      tokensReceived = sourceEvent.tokenAmount * (solAmount / sourceEvent.quoteAmount);
    }

    return {
      ok: true,
      simulated: true,
      txSignature: `dryrun-buy-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      solSpent: solAmount,
      tokensReceived,
      decimals,
      feeSol: 0.000005,
    };
  }

  if (!keypair) throw new Error('PRIVATE_KEY is required when mode=live');
  const decimals = await getTokenDecimals(connection, tokenMint, 6);
  const quote = await fetchJupiterQuote({
    inputMint: config.solMint,
    outputMint: tokenMint,
    amountRaw: lamports.toString(),
    slippageBps,
  });
  const txSignature = await executeJupiterSwap({ connection, keypair, quoteResponse: quote });
  let tokensReceived = quote?.outAmount ? rawToUi(BigInt(quote.outAmount), decimals) : 0;
  const deltas = await readWalletDeltas(connection, txSignature, keypair.publicKey.toBase58());
  const tokenDelta = deltas?.get(tokenMint);
  if (tokenDelta && tokenDelta.delta > 0n) {
    tokensReceived = rawToUi(tokenDelta.delta, tokenDelta.decimals ?? decimals);
  }

  return {
    ok: true,
    simulated: false,
    txSignature,
    solSpent: solAmount,
    tokensReceived,
    decimals,
    feeSol: 0.000005,
  };
}

export async function executeSellSwap({
  mode,
  connection,
  keypair,
  tokenMint,
  tokenAmount,
  decimals = 6,
  slippageBps,
  tokenInfo,
  position,
}) {
  const rawAmount = BigInt(Math.floor(tokenAmount * 10 ** decimals));
  if (rawAmount <= 0n) throw new Error('Token amount too small to sell');

  if (mode === 'dryrun') {
    let solReceived = 0;
    try {
      const quote = await fetchJupiterQuote({
        inputMint: tokenMint,
        outputMint: config.solMint,
        amountRaw: rawAmount.toString(),
        slippageBps,
      });
      if (quote?.outAmount) {
        solReceived = rawToUi(BigInt(quote.outAmount), 9);
      }
    } catch { /* fallback below */ }

    if (solReceived <= 0 && tokenInfo?.priceNative > 0) {
      solReceived = tokenAmount * tokenInfo.priceNative;
    }
    if (solReceived <= 0 && position?.entrySol > 0 && position?.entryTokens > 0) {
      solReceived = tokenAmount * (position.entrySol / position.entryTokens);
    }

    return {
      ok: true,
      simulated: true,
      txSignature: `dryrun-sell-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      tokensSold: tokenAmount,
      solReceived,
      feeSol: 0.000005,
    };
  }

  if (!keypair) throw new Error('PRIVATE_KEY is required when mode=live');
  const quote = await fetchJupiterQuote({
    inputMint: tokenMint,
    outputMint: config.solMint,
    amountRaw: rawAmount.toString(),
    slippageBps,
  }, { retryTransient: true });
  const txSignature = await executeJupiterSwap({
    connection,
    keypair,
    quoteResponse: quote,
    retryBuild: true,
  });
  let solReceived = quote?.outAmount ? rawToUi(BigInt(quote.outAmount), 9) : 0;
  const deltas = await readWalletDeltas(connection, txSignature, keypair.publicKey.toBase58());
  const solDelta = deltas?.get(config.solMint);
  if (solDelta && solDelta.delta > 0n) {
    solReceived = rawToUi(solDelta.delta, 9);
  }

  return {
    ok: true,
    simulated: false,
    txSignature,
    tokensSold: tokenAmount,
    solReceived,
    feeSol: 0.000005,
  };
}
