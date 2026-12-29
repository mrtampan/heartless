import fs from 'node:fs';

export function loadLessons(filePath) {
  try {
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return {
      lessons: Array.isArray(data.lessons) ? data.lessons : [],
      lastUpdate: data.lastUpdate || null,
    };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { lessons: [], lastUpdate: null };
  }
}

export function saveLessons(filePath, data) {
  const payload = {
    ...data,
    lastUpdate: new Date().toISOString(),
  };
  fs.writeFileSync(`${filePath}.tmp`, JSON.stringify(payload, null, 2), 'utf8');
  fs.renameSync(`${filePath}.tmp`, filePath);
}

export function recordLessonBuy(filePath, {
  positionId,
  mode,
  tokenMint,
  symbol,
  name,
  boughtAt,
  sourceWallet,
  sourceWalletName,
  sourceTxSignature,
  sourceBuySol,
  entrySol,
  entryTokens,
  solPriceUsd,
  txSignature,
  tokenSnapshot,
}) {
  const data = loadLessons(filePath);
  const existing = data.lessons.find(lesson =>
    lesson.id === positionId && lesson.mode === mode && lesson.status === 'OPEN',
  );
  if (existing) {
    existing.entry.solSpent += entrySol;
    existing.entry.tokensReceived += entryTokens;
    existing.entry.entryPriceSol = existing.entry.tokensReceived > 0
      ? existing.entry.solSpent / existing.entry.tokensReceived
      : null;
    saveLessons(filePath, data);
    return existing;
  }

  const entryPriceSol = entryTokens > 0 ? entrySol / entryTokens : null;
  const lesson = {
    id: positionId,
    mode,
    tokenMint,
    symbol: symbol || tokenSnapshot?.symbol || null,
    name: name || tokenSnapshot?.name || null,
    boughtAt,
    sourceWallet,
    sourceWalletName,
    sourceTxSignature,
    sourceBuySol,
    entry: {
      solSpent: entrySol,
      tokensReceived: entryTokens,
      entryPriceSol,
      solPriceUsd,
      txSignature,
    },
    tokenSnapshot: tokenSnapshot || {},
    exits: [],
    totalSolReceived: 0,
    realizedPnlSol: 0,
    realizedPnlPercent: 0,
    status: 'OPEN',
    outcome: 'OPEN',
    closedAt: null,
    holdDurationSeconds: null,
  };
  data.lessons.push(lesson);
  saveLessons(filePath, data);
  return lesson;
}

export function recordLessonSell(filePath, {
  positionId,
  tokenMint,
  soldAt,
  sellPercent,
  tokensSold,
  solReceived,
  txSignature,
  closed,
}) {
  const data = loadLessons(filePath);
  const lesson = [...data.lessons].reverse().find(
    l => (positionId && l.id === positionId) || (l.tokenMint === tokenMint && l.status === 'OPEN'),
  );
  if (!lesson) return null;

  lesson.exits.push({
    soldAt,
    sellPercent,
    tokensSold,
    solReceived,
    txSignature,
  });
  lesson.totalSolReceived = Number((lesson.totalSolReceived + solReceived).toFixed(9));
  const spent = lesson.entry?.solSpent || 0;
  lesson.realizedPnlSol = Number((lesson.totalSolReceived - spent).toFixed(9));
  lesson.realizedPnlPercent = spent > 0 ? Number(((lesson.realizedPnlSol / spent) * 100).toFixed(2)) : 0;

  if (closed) {
    lesson.status = 'CLOSED';
    lesson.closedAt = soldAt;
    const boughtMs = Date.parse(lesson.boughtAt);
    const closedMs = Date.parse(soldAt);
    if (Number.isFinite(boughtMs) && Number.isFinite(closedMs)) {
      lesson.holdDurationSeconds = Math.max(0, Math.floor((closedMs - boughtMs) / 1000));
    }
    if (lesson.realizedPnlSol > 0.000001) lesson.outcome = 'WIN';
    else if (lesson.realizedPnlSol < -0.000001) lesson.outcome = 'LOSS';
    else lesson.outcome = 'BREAKEVEN';
  }

  saveLessons(filePath, data);
  return lesson;
}
