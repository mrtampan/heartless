import { config } from './config.js';
import { solPriceUsd, tokenMeta } from './price.js';

async function fetchJson(url, timeoutMs = 6000) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

function pickBestSolanaPair(pairs) {
  if (!Array.isArray(pairs) || !pairs.length) return null;
  const solanaPairs = pairs.filter(p => p.chainId === 'solana');
  if (!solanaPairs.length) return null;
  return solanaPairs.sort((a, b) => (Number(b.liquidity?.usd) || 0) - (Number(a.liquidity?.usd) || 0))[0];
}

export async function fetchTokenDetails(mint, knownSolPrice = 0) {
  const solUsd = knownSolPrice > 0 ? knownSolPrice : await solPriceUsd();
  const [dexData, pumpData, jupMeta] = await Promise.all([
    fetchJson(`https://api.dexscreener.com/latest/dex/tokens/${mint}`),
    fetchJson(`https://frontend-api-v3.pump.fun/coins/${mint}`),
    tokenMeta(mint),
  ]);

  const pair = pickBestSolanaPair(dexData?.pairs);
  const now = Date.now();

  let createdAtMs = null;
  if (pair?.pairCreatedAt) {
    createdAtMs = Number(pair.pairCreatedAt);
  } else if (pumpData?.created_timestamp) {
    createdAtMs = Number(pumpData.created_timestamp);
  }

  const tokenAgeSeconds = createdAtMs && Number.isFinite(createdAtMs)
    ? Math.max(0, Math.floor((now - createdAtMs) / 1000))
    : null;

  let deploySol = null;
  if (pair?.liquidity?.quote != null && pair?.quoteToken?.address === config.solMint) {
    deploySol = Number(pair.liquidity.quote);
  } else if (pair?.liquidity?.usd != null && solUsd > 0) {
    deploySol = Number(pair.liquidity.usd) / 2 / solUsd;
  } else if (pumpData?.virtual_sol_reserves != null) {
    deploySol = Number(pumpData.virtual_sol_reserves) / 1e9;
  }

  const priceUsd = pair?.priceUsd != null
    ? Number(pair.priceUsd)
    : (pumpData?.usd_market_cap && pumpData?.total_supply
      ? Number(pumpData.usd_market_cap) / (Number(pumpData.total_supply) / 1e6)
      : null);

  const priceNative = pair?.priceNative != null
    ? Number(pair.priceNative)
    : (priceUsd != null && solUsd > 0 ? priceUsd / solUsd : null);

  const symbol = pair?.baseToken?.symbol || pumpData?.symbol || jupMeta?.symbol || null;
  const name = pair?.baseToken?.name || pumpData?.name || jupMeta?.name || null;

  return {
    mint,
    symbol,
    name,
    dexId: pair?.dexId || (pumpData ? 'pumpfun' : null),
    pairAddress: pair?.pairAddress || pumpData?.bonding_curve || null,
    pairCreatedAt: createdAtMs ? new Date(createdAtMs).toISOString() : null,
    tokenAgeSeconds,
    deploySol: deploySol != null && Number.isFinite(deploySol) ? Number(deploySol.toFixed(4)) : null,
    liquidityUsd: pair?.liquidity?.usd != null ? Number(pair.liquidity.usd) : null,
    fdv: pair?.fdv != null ? Number(pair.fdv) : null,
    marketCap: pair?.marketCap != null ? Number(pair.marketCap) : (pumpData?.usd_market_cap != null ? Number(pumpData.usd_market_cap) : null),
    priceUsd,
    priceNative,
    volume24h: pair?.volume?.h24 != null ? Number(pair.volume.h24) : null,
    txns24h: pair?.txns?.h24 ? { buys: pair.txns.h24.buys ?? 0, sells: pair.txns.h24.sells ?? 0 } : null,
    priceChange24h: pair?.priceChange?.h24 != null ? Number(pair.priceChange.h24) : null,
    socials: pair?.info?.socials || [
      ...(pumpData?.twitter ? [{ type: 'twitter', url: pumpData.twitter }] : []),
      ...(pumpData?.telegram ? [{ type: 'telegram', url: pumpData.telegram }] : []),
    ],
    websites: pair?.info?.websites || (pumpData?.website ? [{ url: pumpData.website }] : []),
    pumpfunComplete: pumpData?.complete ?? null,
    fetchedAt: new Date(now).toISOString(),
  };
}
