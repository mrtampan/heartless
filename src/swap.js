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

async function prepareJupiterSwap({ keypair, quoteResponse, retryBuild = false }) {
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
  const { swapTransaction, lastValidBlockHeight } = await res.json();
  if (!swapTransaction || !Number.isSafeInteger(lastValidBlockHeight) || lastValidBlockHeight <= 0) {
    throw new Error('Missing swap transaction or expiry from Jupiter');
  }

  const tx = VersionedTransaction.deserialize(Buffer.from(swapTransaction, 'base64'));
  tx.sign([keypair]);
  return {
    signature: bs58.encode(tx.signatures[0]),
    blockhash: tx.message.recentBlockhash,
    lastValidBlockHeight,
    transaction: Buffer.from(tx.serialize()).toString('base64'),
  };
}

async function sendPreparedSwap(connection, { signature, blockhash, lastValidBlockHeight, transaction }) {
  await connection.sendRawTransaction(Buffer.from(transaction, 'base64'), {
    skipPreflight: false,
    maxRetries: 3,
  });

  const confirmation = await connection.confirmTransaction(
    { signature, blockhash, lastValidBlockHeight }, 'confirmed',
  );
  if (confirmation?.value?.err) {
    throw new Error(`Swap tx failed on-chain: ${JSON.stringify(confirmation.value.err)}`);
  }
  return signature;
}

export async function executeJupiterSwap({ connection, keypair, quoteResponse }) {
  return sendPreparedSwap(connection, await prepareJupiterSwap({ keypair, quoteResponse }));
}

async function getSwapStatus(connection, signature) {
  const result = await connection.getSignatureStatuses([signature], { searchTransactionHistory: true });
  return result.value[0];
}

async function resumePreparedSell(connection, swap) {
  let status = await getSwapStatus(connection, swap.signature);
  if (!status) {
    const height = await connection.getBlockHeight('finalized');
    if (!Number.isSafeInteger(height) || height < 0) throw new Error('Invalid finalized block height');
    if (height <= swap.lastValidBlockHeight) {
      // The same signed bytes have the same signature, including after an ambiguous send error.
      return sendPreparedSwap(connection, swap);
    }

    // Check history after the expiry boundary to catch a transaction that landed during the first lookup.
    status = await getSwapStatus(connection, swap.signature);
    if (!status) {
      const tx = await connection.getTransaction(swap.signature, {
        commitment: 'finalized',
        maxSupportedTransactionVersion: 1,
      });
      if (tx?.meta) return tx.meta.err ? null : swap.signature;
      const firstSlot = await connection.getFirstAvailableBlock();
      if (tx || !Number.isSafeInteger(firstSlot) || firstSlot < 0 || firstSlot > swap.preparedAtSlot) {
        throw new Error(`RPC history cannot establish the outcome of SELL ${swap.signature}`);
      }
      return null;
    }
  }

  if (status.confirmationStatus === 'finalized') return status.err ? null : swap.signature;
  if (status.confirmationStatus === 'confirmed' && !status.err) return swap.signature;
  throw new Error(`Awaiting confirmation of SELL ${swap.signature}`);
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
  preparedSwap,
  legacyTokenAmount,
  onSwapPrepared,
}) {
  const rawAmount = BigInt(Math.round(tokenAmount * 10 ** decimals));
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
  let swap = preparedSwap;
  const wallet = keypair.publicKey.toBase58();
  if (swap && swap.wallet !== wallet) {
    throw new Error(`Pending SELL ${swap.signature} belongs to another wallet`);
  }
  let txSignature = swap ? await resumePreparedSell(connection, swap) : null;
  if (!txSignature) {
    const preparedAtSlot = onSwapPrepared ? await connection.getSlot('finalized') : null;
    if (onSwapPrepared && (!Number.isSafeInteger(preparedAtSlot) || preparedAtSlot < 0)) {
      throw new Error('Invalid finalized slot for SELL recovery');
    }
    const quote = await fetchJupiterQuote({
      inputMint: tokenMint,
      outputMint: config.solMint,
      amountRaw: rawAmount.toString(),
      slippageBps,
    }, { retryTransient: true });
    swap = {
      ...await prepareJupiterSwap({ keypair, quoteResponse: quote, retryBuild: true }),
      preparedAtSlot,
      wallet,
      outAmount: quote.outAmount,
      tokenAmount,
    };
    await onSwapPrepared?.(swap);
    txSignature = await sendPreparedSwap(connection, swap);
  }

  let solReceived = swap.outAmount ? rawToUi(BigInt(swap.outAmount), 9) : 0;
  const deltas = await readWalletDeltas(connection, txSignature, wallet);
  const solDelta = deltas?.get(config.solMint);
  if (solDelta && solDelta.delta > 0n) {
    solReceived = rawToUi(solDelta.delta, 9);
  }

  return {
    ok: true,
    simulated: false,
    txSignature,
    tokensSold: swap.tokenAmount ?? legacyTokenAmount ?? tokenAmount,
    solReceived,
    feeSol: 0.000005,
  };
}
