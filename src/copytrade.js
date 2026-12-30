import { config, DEFAULT_REPEAT_BUY_COOLDOWN, paths } from "./config.js";
import { loadState, saveState, briefingDay } from "./monitoring.js";
import { fetchTokenDetails } from "./token-info.js";
import { recordLessonBuy, recordLessonSell } from "./lessons.js";
import { solPriceUsd } from "./price.js";
import {
  executeBuySwap,
  executeSellSwap,
  getLiveSolBalance,
  loadKeypair,
} from "./swap.js";
import { sendHtml } from "./telegram.js";

const MS_PER_HOUR = 3_600_000;

function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function short(value) {
  return value ? `${value.slice(0, 5)}…${value.slice(-5)}` : "Unknown";
}

function fmtNum(value, maxDecimals = 6) {
  return Number(value || 0).toLocaleString("en-US", {
    maximumFractionDigits: maxDecimals,
  });
}

function defaultCopyState(dryrunInitialSol) {
  return {
    dryrunSolBalance: dryrunInitialSol,
    openPositions: {},
    closedPositions: [],
    trades: [],
    morningPnlReport: null,
  };
}

export class CopytradeEngine {
  constructor(options = {}) {
    this.copyConfig = options.copyConfig || config.copytrade;
    this.morningTime =
      options.morningTime || config.telegram.morningBriefingTime || "08:10";
    this.statePath = options.statePath || paths.state;
    this.lessonsPath = options.lessonsPath || paths.lessons;
    this.connection = options.connection || null;
    this.keypair =
      options.keypair !== undefined
        ? options.keypair
        : this.copyConfig.mode === "live"
          ? loadKeypair()
          : null;

    this.fetchTokenDetailsFn = options.fetchTokenDetailsFn || fetchTokenDetails;
    this.executeBuyFn = options.executeBuyFn || executeBuySwap;
    this.executeSellFn = options.executeSellFn || executeSellSwap;
    this.getLiveSolBalanceFn = options.getLiveSolBalanceFn || getLiveSolBalance;
    this.solPriceFn = options.solPriceFn || solPriceUsd;
    this.notifyFn = options.notifyFn || sendHtml;
    this.onStateCommit = options.onStateCommit || null;

    this.state = loadState(this.statePath);
    if (!this.state.copytrade) {
      this.commitCopyState(defaultCopyState(this.copyConfig.dryrunInitialSol));
    }
    this.sendingMorningReport = false;
    this.inflightMints = new Set();
  }

  setConnection(connection) {
    this.connection = connection;
  }

  syncState(state) {
    this.state = state;
    if (!this.state.copytrade) {
      this.commitCopyState(defaultCopyState(this.copyConfig.dryrunInitialSol));
    }
  }

  get copyState() {
    if (!this.state.copytrade) {
      this.state.copytrade = defaultCopyState(this.copyConfig.dryrunInitialSol);
    }
    return this.state.copytrade;
  }

  commitCopyState(nextCopyState) {
    if (this.onStateCommit) {
      this.state = this.onStateCommit({ copytrade: nextCopyState });
    } else {
      const next = {
        ...this.state,
        copytrade: nextCopyState,
        lastUpdate: new Date().toISOString(),
      };
      saveState(this.statePath, next);
      this.state = next;
    }
  }

  async getAvailableSol() {
    if (this.copyConfig.mode === "dryrun") {
      return Number(
        this.copyState.dryrunSolBalance ?? this.copyConfig.dryrunInitialSol,
      );
    }
    return this.getLiveSolBalanceFn(this.connection, this.keypair);
  }

  async handleTradeEvent(event, { isBackfill = false, pendingSell, onSwapPrepared } = {}) {
    if (isBackfill) return { action: "SKIP", reason: "backfill" };
    if (!event?.tokenMint) return { action: "SKIP", reason: "invalid_event" };

    if (this.inflightMints.has(event.tokenMint)) {
      return { action: "SKIP", reason: "inflight" };
    }
    this.inflightMints.add(event.tokenMint);
    try {
      if (event.type === "BUY") {
        return await this.processBuySignal(event);
      }
      if (event.type === "SELL") {
        return await this.processSellSignal(event, { pendingSell, onSwapPrepared });
      }
      return { action: "SKIP", reason: "unknown_type" };
    } finally {
      this.inflightMints.delete(event.tokenMint);
    }
  }

  async skipTrade(event, reason, details) {
    const tokenLabel = event.tokenSymbol || short(event.tokenMint);
    const mode = this.copyConfig.mode.toUpperCase();
    console.log(`[copytrade] SKIP ${event.type} ${tokenLabel}: ${details}`);
    const message = [
      `<b>[${mode}] COPYTRADE SKIP ${event.type} ${esc(tokenLabel)}</b>`,
      `Reason: ${esc(details)}`,
      `Mint: <code>${esc(event.tokenMint)}</code>`,
      event.walletName || event.wallet ? `Source: ${esc(event.walletName || event.wallet)}` : null,
    ].filter(Boolean).join("\n");

    try {
      await this.notifyFn(message);
    } catch (error) {
      console.warn(`[copytrade] Could not notify Telegram of skipped ${event.type}: ${error.message}`);
    }
    return { action: "SKIP", reason };
  }

  async processBuySignal(event) {
    if (event.quoteSymbol !== "SOL") {
      return this.skipTrade(event, "non_sol_quote", `Target quote is ${event.quoteSymbol || "unknown"} (requires SOL)`);
    }
    if ((event.quoteAmount ?? 0) < this.copyConfig.minTargetBuySol) {
      return this.skipTrade(
        event,
        `target_buy_below_${this.copyConfig.minTargetBuySol}_sol`,
        `Target buy ${event.quoteAmount ?? 0} SOL < minTargetBuySol ${this.copyConfig.minTargetBuySol} SOL`,
      );
    }

    const cs = this.copyState;
    const { repeatBuyCooldownEnabled, repeatBuyCooldownTriggerCount, repeatBuyCooldownHours } = {
      ...DEFAULT_REPEAT_BUY_COOLDOWN,
      ...this.copyConfig,
    };
    if (repeatBuyCooldownEnabled && repeatBuyCooldownHours > 0) {
      const cooldownMs = repeatBuyCooldownHours * MS_PER_HOUR;
      const buys = cs.trades.filter((trade) =>
        trade.type === "BUY" && trade.mode === this.copyConfig.mode && trade.tokenMint === event.tokenMint,
      );
      const latestBuy = buys.at(-1);
      if (latestBuy) {
        const remainingMs = latestBuy.timestamp + cooldownMs - Date.now();
        const windowStart = latestBuy.timestamp - cooldownMs;
        if (remainingMs > 0 &&
            buys.filter((trade) => trade.timestamp > windowStart).length >= repeatBuyCooldownTriggerCount) {
          return this.skipTrade(
            event, "token_buy_cooldown",
            `Token buy cooldown: up to ${Math.ceil(remainingMs / MS_PER_HOUR)} hour(s) remaining`,
          );
        }
      }
    }
    const existingPosition = cs.openPositions[event.tokenMint];
    if (
      existingPosition &&
      (!this.copyConfig.allowMultipleBuysPerToken || existingPosition.mode !== this.copyConfig.mode)
    ) {
      return this.skipTrade(event, "already_in_position", "A position for this token is already open");
    }

    const openCount = Object.values(cs.openPositions).filter(
      (position) => position.mode === this.copyConfig.mode,
    ).length;
    if (openCount >= this.copyConfig.maxPosition) {
      return this.skipTrade(event, "max_position_reached", `maxPosition (${openCount}/${this.copyConfig.maxPosition})`);
    }

    const solBalance = await this.getAvailableSol();
    const availableAfterReserve = solBalance - this.copyConfig.gasReserve;
    if (
      availableAfterReserve < this.copyConfig.minSolToOpen ||
      availableAfterReserve < this.copyConfig.buyAmountSol
    ) {
      return this.skipTrade(
        event, "insufficient_sol",
        `Insufficient SOL (balance=${solBalance.toFixed(4)}, reserve=${this.copyConfig.gasReserve})`,
      );
    }

    const solUsd = await this.solPriceFn();
    const tokenInfo = await this.fetchTokenDetailsFn(event.tokenMint, solUsd);

    if (this.copyConfig.minTokenAge > 0) {
      if (
        tokenInfo.tokenAgeSeconds == null ||
        tokenInfo.tokenAgeSeconds < this.copyConfig.minTokenAge
      ) {
        const age = tokenInfo.tokenAgeSeconds == null
          ? "token age unavailable"
          : `age=${tokenInfo.tokenAgeSeconds}s`;
        return this.skipTrade(event, "min_token_age", `${age} (minTokenAge=${this.copyConfig.minTokenAge}s)`);
      }
    }

    const maxTokenAgeHours = this.copyConfig.maxTokenAge;
    if (maxTokenAgeHours > 0) {
      if (!Number.isFinite(tokenInfo.tokenAgeSeconds)) {
        return this.skipTrade(event, "max_token_age", `token age unavailable (maxTokenAge=${maxTokenAgeHours}h)`);
      }

      const tokenAgeHours = tokenInfo.tokenAgeSeconds / 3600;
      if (tokenAgeHours > maxTokenAgeHours) {
        return this.skipTrade(event, "max_token_age", `age=${fmtNum(tokenAgeHours)}h > maxTokenAge=${maxTokenAgeHours}h`);
      }
    }

    if (this.copyConfig.minLiquiditySol > 0) {
      if (
        tokenInfo.deploySol == null ||
        tokenInfo.deploySol < this.copyConfig.minLiquiditySol
      ) {
        const liquidity = tokenInfo.deploySol == null
          ? "token liquidity unavailable"
          : `liquidity=${tokenInfo.deploySol} SOL`;
        return this.skipTrade(event, "min_liquidity_sol", `${liquidity} (minLiquiditySol=${this.copyConfig.minLiquiditySol} SOL)`);
      }
    }

    const buySol = this.copyConfig.buyAmountSol;
    const swapResult = await this.executeBuyFn({
      mode: this.copyConfig.mode,
      connection: this.connection,
      keypair: this.keypair,
      tokenMint: event.tokenMint,
      solAmount: buySol,
      slippageBps: this.copyConfig.slippageBps,
      tokenInfo,
      sourceEvent: event,
    });

    const nowIso = new Date().toISOString();
    const nowMs = Date.now();
    const positionId = existingPosition?.id ?? `${event.tokenMint}:${nowMs}`;
    const symbol = event.tokenSymbol || tokenInfo.symbol || null;
    const name =
      event.tokenName || tokenInfo.name || symbol || short(event.tokenMint);

    const newPosition = existingPosition ? {
      ...existingPosition,
      entrySol: existingPosition.entrySol + swapResult.solSpent,
      entryTokens: existingPosition.entryTokens + swapResult.tokensReceived,
      remainingTokens: existingPosition.remainingTokens + swapResult.tokensReceived,
    } : {
      id: positionId,
      tokenMint: event.tokenMint,
      symbol,
      name,
      mode: this.copyConfig.mode,
      sourceWallet: event.wallet,
      sourceWalletName: event.walletName,
      sourceTxSignature: event.signature,
      boughtAt: nowIso,
      boughtAtMs: nowMs,
      entrySol: swapResult.solSpent,
      entryTokens: swapResult.tokensReceived,
      remainingTokens: swapResult.tokensReceived,
      decimals: swapResult.decimals ?? 6,
      totalSoldTokens: 0,
      totalSolReceived: 0,
      realizedPnlSol: 0,
      txSignature: swapResult.txSignature,
      exits: [],
    };

    const tradeRecord = {
      id: `buy:${swapResult.txSignature}`,
      positionId,
      type: "BUY",
      mode: this.copyConfig.mode,
      tokenMint: event.tokenMint,
      symbol,
      name,
      solAmount: swapResult.solSpent,
      tokenAmount: swapResult.tokensReceived,
      solPriceUsd: solUsd,
      usdValue: swapResult.solSpent * solUsd,
      sourceWallet: event.wallet,
      sourceWalletName: event.walletName,
      sourceTxSignature: event.signature,
      txSignature: swapResult.txSignature,
      timestamp: nowMs,
      datetime: nowIso,
    };

    const nextDryrunBal =
      this.copyConfig.mode === "dryrun"
        ? Number(
            (
              solBalance -
              swapResult.solSpent -
              (swapResult.feeSol || 0)
            ).toFixed(9),
          )
        : cs.dryrunSolBalance;

    this.commitCopyState({
      ...cs,
      dryrunSolBalance: nextDryrunBal,
      openPositions: {
        ...cs.openPositions,
        [event.tokenMint]: newPosition,
      },
      trades: [...cs.trades, tradeRecord],
    });

    recordLessonBuy(this.lessonsPath, {
      positionId,
      mode: this.copyConfig.mode,
      tokenMint: event.tokenMint,
      symbol,
      name,
      boughtAt: nowIso,
      sourceWallet: event.wallet,
      sourceWalletName: event.walletName,
      sourceTxSignature: event.signature,
      sourceBuySol: event.quoteAmount,
      entrySol: swapResult.solSpent,
      entryTokens: swapResult.tokensReceived,
      solPriceUsd: solUsd,
      txSignature: swapResult.txSignature,
      tokenSnapshot: tokenInfo,
    });

    console.log(
      `[copytrade:${this.copyConfig.mode.toUpperCase()}] BUY ${symbol || short(event.tokenMint)} | ${swapResult.solSpent} SOL -> ${fmtNum(swapResult.tokensReceived, 4)} | source=${event.walletName}`,
    );
    await this.notifyFn(
      this.formatBuyNotification(tradeRecord, tokenInfo, event),
    );

    return { action: "BUY", trade: tradeRecord, position: newPosition };
  }

  async processSellSignal(event, { pendingSell, onSwapPrepared } = {}) {
    const cs = this.copyState;
    const recordedSells = pendingSell ? cs.trades.filter(trade =>
      trade.type === "SELL" && trade.mode === pendingSell.mode &&
      trade.tokenMint === event.tokenMint && trade.sourceWallet === event.wallet &&
      trade.sourceTxSignature === event.signature
    ) : [];
    if (recordedSells.some(trade => trade.closed)) {
      return { action: "SKIP", reason: "sell_already_recorded" };
    }
    const position = cs.openPositions[event.tokenMint];
    if (!position) {
      return this.skipTrade(event, "no_open_position", "No open position for this token");
    }
    if (position.mode !== this.copyConfig.mode) {
      return this.skipTrade(
        { ...event, tokenSymbol: event.tokenSymbol || position.symbol },
        "mode_mismatch",
        `Position mode ${position.mode || "unknown"} differs from bot mode ${this.copyConfig.mode}`,
      );
    }

    const tokensToSell = position.remainingTokens;
    const savedSwap = pendingSell?.swap;
    const preparedSwap = recordedSells.some(trade => trade.txSignature === savedSwap?.signature)
      ? undefined
      : savedSwap;
    const decimals = position.decimals ?? 6;
    const tokenScale = 10 ** decimals;
    let legacyTokenAmount;
    if (preparedSwap && preparedSwap.tokenAmount == null) {
      // Recover the amount encoded by older signed partial swaps before selling the remainder.
      const targetPercent = event.soldAll || event.soldPercent >= 99.5
        ? 100
        : Math.min(100, Math.max(0.01, event.soldPercent ?? 100));
      legacyTokenAmount = Math.floor(tokensToSell * (targetPercent / 100) * tokenScale) / tokenScale;
    }

    if (tokensToSell <= 0) {
      return this.skipTrade(event, "zero_remaining_tokens", "No remaining tokens to sell");
    }

    const solUsd = await this.solPriceFn();
    const tokenInfo = await this.fetchTokenDetailsFn(event.tokenMint, solUsd);

    const swapResult = await this.executeSellFn({
      mode: this.copyConfig.mode,
      connection: this.connection,
      keypair: this.keypair,
      tokenMint: event.tokenMint,
      tokenAmount: tokensToSell,
      decimals,
      slippageBps: this.copyConfig.slippageBps,
      tokenInfo,
      position,
      preparedSwap,
      legacyTokenAmount,
      onSwapPrepared,
    });

    const nowIso = new Date().toISOString();
    const nowMs = Date.now();
    const tokensSold = swapResult.tokensSold ?? tokensToSell;
    const remainingTokens = Math.max(
      0, Math.round((tokensToSell - tokensSold) * tokenScale) / tokenScale,
    );
    const closed = remainingTokens === 0;
    const sellPercent = closed ? 100 : (tokensSold / tokensToSell) * 100;

    const totalSoldTokens = position.totalSoldTokens + tokensSold;
    const totalSolReceived = Number(
      (position.totalSolReceived + swapResult.solReceived).toFixed(9),
    );
    const realizedPnlSol = Number(
      (totalSolReceived - position.entrySol).toFixed(9),
    );
    const realizedPnlPercent =
      position.entrySol > 0
        ? Number(((realizedPnlSol / position.entrySol) * 100).toFixed(2))
        : 0;

    const updatedPosition = {
      ...position,
      remainingTokens,
      totalSoldTokens,
      totalSolReceived,
      realizedPnlSol,
      realizedPnlPercent,
      closedAt: closed ? nowIso : null,
      closedAtMs: closed ? nowMs : null,
      exits: [
        ...position.exits,
        {
          soldAt: nowIso,
          sellPercent,
          tokensSold,
          solReceived: swapResult.solReceived,
          txSignature: swapResult.txSignature,
        },
      ],
    };

    const tradeRecord = {
      id: `sell:${swapResult.txSignature}`,
      positionId: position.id,
      type: "SELL",
      mode: this.copyConfig.mode,
      tokenMint: event.tokenMint,
      symbol: position.symbol,
      name: position.name,
      sellPercent,
      closed,
      solAmount: swapResult.solReceived,
      tokenAmount: tokensSold,
      solPriceUsd: solUsd,
      usdValue: swapResult.solReceived * solUsd,
      realizedPnlSol,
      realizedPnlPercent,
      sourceWallet: event.wallet,
      sourceWalletName: event.walletName,
      sourceTxSignature: event.signature,
      txSignature: swapResult.txSignature,
      timestamp: nowMs,
      datetime: nowIso,
    };

    const nextOpen = { ...cs.openPositions };
    const nextClosed = [...cs.closedPositions];
    if (closed) {
      delete nextOpen[event.tokenMint];
      nextClosed.push(updatedPosition);
    } else {
      nextOpen[event.tokenMint] = updatedPosition;
    }

    const currentBal =
      this.copyConfig.mode === "dryrun"
        ? Number(cs.dryrunSolBalance ?? this.copyConfig.dryrunInitialSol)
        : cs.dryrunSolBalance;
    const nextDryrunBal =
      this.copyConfig.mode === "dryrun"
        ? Number(
            (
              currentBal +
              swapResult.solReceived -
              (swapResult.feeSol || 0)
            ).toFixed(9),
          )
        : cs.dryrunSolBalance;

    this.commitCopyState({
      ...cs,
      dryrunSolBalance: nextDryrunBal,
      openPositions: nextOpen,
      closedPositions: nextClosed,
      trades: [...cs.trades, tradeRecord],
    });

    recordLessonSell(this.lessonsPath, {
      positionId: position.id,
      tokenMint: event.tokenMint,
      soldAt: nowIso,
      sellPercent,
      tokensSold,
      solReceived: swapResult.solReceived,
      txSignature: swapResult.txSignature,
      closed,
    });

    console.log(
      `[copytrade:${this.copyConfig.mode.toUpperCase()}] SELL ${position.symbol || short(event.tokenMint)} | ${sellPercent.toFixed(1)}% -> ${fmtNum(swapResult.solReceived, 4)} SOL | PnL: ${realizedPnlSol >= 0 ? "+" : ""}${fmtNum(realizedPnlSol, 4)} SOL (${realizedPnlPercent}%)`,
    );
    await this.notifyFn(
      this.formatSellNotification(tradeRecord, updatedPosition),
    );

    if (!closed) return this.processSellSignal(event, { pendingSell, onSwapPrepared });
    return { action: "SELL", trade: tradeRecord, position: updatedPosition };
  }

  formatBuyNotification(trade, tokenInfo, sourceEvent) {
    const modeTag = trade.mode === "live" ? "LIVE" : "DRYRUN";
    const tokenLabel = trade.symbol || short(trade.tokenMint);
    const txLine =
      trade.mode === "live"
        ? `<a href="https://solscan.io/tx/${encodeURIComponent(trade.txSignature)}">View TX</a>`
        : `Sim TX: <code>${esc(trade.txSignature)}</code>`;
    const ageStr =
      tokenInfo?.tokenAgeSeconds != null
        ? `${tokenInfo.tokenAgeSeconds}s`
        : "N/A";
    const deployStr =
      tokenInfo?.deploySol != null
        ? `${fmtNum(tokenInfo.deploySol, 2)} SOL`
        : "N/A";

    return [
      `<b>[${modeTag}] COPYTRADE BUY ${esc(tokenLabel)}</b>`,
      `Token: ${esc(trade.name || tokenLabel)}`,
      `Mint: <code>${esc(trade.tokenMint)}</code>`,
      `Spent: ${fmtNum(trade.solAmount, 4)} SOL ($${fmtNum(trade.usdValue, 2)})`,
      `Received: ${fmtNum(trade.tokenAmount, 4)} ${esc(trade.symbol || "")}`,
      `Age: ${ageStr} | Deploy/Liq: ${deployStr}`,
      `Copy from: ${esc(sourceEvent.walletName)} (${fmtNum(sourceEvent.quoteAmount, 3)} SOL)`,
      txLine,
    ].join("\n");
  }

  formatSellNotification(trade, position) {
    const modeTag = trade.mode === "live" ? "LIVE" : "DRYRUN";
    const tokenLabel = trade.symbol || short(trade.tokenMint);
    const pnlSign = trade.realizedPnlSol >= 0 ? "+" : "";
    const txLine =
      trade.mode === "live"
        ? `<a href="https://solscan.io/tx/${encodeURIComponent(trade.txSignature)}">View TX</a>`
        : `Sim TX: <code>${esc(trade.txSignature)}</code>`;

    return [
      `<b>[${modeTag}] COPYTRADE SELL ${esc(tokenLabel)}${trade.closed ? " (FULL EXIT)" : ""}</b>`,
      `Token: ${esc(trade.name || tokenLabel)}`,
      `Mint: <code>${esc(trade.tokenMint)}</code>`,
      `Sold Portion: ${trade.sellPercent.toFixed(2)}% (${fmtNum(trade.tokenAmount, 4)} ${esc(trade.symbol || "")})`,
      `Received: ${fmtNum(trade.solAmount, 4)} SOL ($${fmtNum(trade.usdValue, 2)})`,
      `Realized PnL: ${pnlSign}${fmtNum(trade.realizedPnlSol, 4)} SOL (${pnlSign}${trade.realizedPnlPercent}%)`,
      `Copy from: ${esc(trade.sourceWalletName)}`,
      txLine,
    ].join("\n");
  }

  formatMorningPnlReport({ date, from, until }, solUsd = 0) {
    const cs = this.copyState;
    const dayTrades = (cs.trades || []).filter(
      (t) =>
        t.mode === this.copyConfig.mode &&
        t.timestamp >= from &&
        t.timestamp < until,
    );
    const buys = dayTrades.filter((t) => t.type === "BUY");
    const sells = dayTrades.filter((t) => t.type === "SELL");
    const fullExits = sells.filter((t) => t.closed);

    const dayClosed = (cs.closedPositions || []).filter(
      (p) =>
        p.mode === this.copyConfig.mode &&
        p.closedAtMs >= from &&
        p.closedAtMs < until,
    );
    const wins = dayClosed.filter((p) => p.realizedPnlSol > 0.000001);
    const losses = dayClosed.filter((p) => p.realizedPnlSol < -0.000001);
    const winRate = dayClosed.length
      ? ((wins.length / dayClosed.length) * 100).toFixed(1)
      : "0.0";

    const solSpent = buys.reduce((sum, t) => sum + (t.solAmount || 0), 0);
    const solReceived = sells.reduce((sum, t) => sum + (t.solAmount || 0), 0);
    const realizedPnlSol = dayClosed.reduce(
      (sum, p) => sum + (p.realizedPnlSol || 0),
      0,
    );
    const closedCostBasis = dayClosed.reduce(
      (sum, p) => sum + (p.entrySol || 0),
      0,
    );
    const realizedPnlPct =
      closedCostBasis > 0
        ? ((realizedPnlSol / closedCostBasis) * 100).toFixed(2)
        : "0.00";

    const openList = Object.values(cs.openPositions || {}).filter(
      (p) => p.mode === this.copyConfig.mode,
    );
    const openCostSol = openList.reduce((sum, p) => sum + (p.entrySol || 0), 0);

    const sortedClosed = [...dayClosed].sort(
      (a, b) => (b.realizedPnlSol || 0) - (a.realizedPnlSol || 0),
    );
    const best = sortedClosed[0];
    const worst = sortedClosed.at(-1);

    const pnlSign = realizedPnlSol >= 0 ? "+" : "";
    const pnlUsdStr =
      solUsd > 0 ? ` (${pnlSign}$${fmtNum(realizedPnlSol * solUsd, 2)})` : "";

    const lines = [
      `<b>Morning Report PnL | ${date} WIB</b>`,
      `Mode: <b>${this.copyConfig.mode.toUpperCase()}</b>`,
      `Trades: BUY ${buys.length} | SELL ${sells.length} | FULL EXIT ${fullExits.length}`,
      `Closed Positions: ${dayClosed.length} (Win ${wins.length} / Loss ${losses.length} | WR ${winRate}%)`,
      `SOL Spent: ${fmtNum(solSpent, 4)} SOL | SOL Received: ${fmtNum(solReceived, 4)} SOL`,
      `Realized PnL: <b>${pnlSign}${fmtNum(realizedPnlSol, 4)} SOL</b> (${pnlSign}${realizedPnlPct}%)${pnlUsdStr}`,
      `Open Positions: ${openList.length}/${this.copyConfig.maxPosition} (Cost: ${fmtNum(openCostSol, 4)} SOL)`,
    ];

    if (this.copyConfig.mode === "dryrun") {
      lines.push(`Dryrun Balance: ${fmtNum(cs.dryrunSolBalance, 4)} SOL`);
    }
    if (best) {
      lines.push(
        `Best: ${esc(best.symbol || short(best.tokenMint))} (${best.realizedPnlSol >= 0 ? "+" : ""}${fmtNum(best.realizedPnlSol, 4)} SOL)`,
      );
    }
    if (worst && worst.id !== best?.id) {
      lines.push(
        `Worst: ${esc(worst.symbol || short(worst.tokenMint))} (${worst.realizedPnlSol >= 0 ? "+" : ""}${fmtNum(worst.realizedPnlSol, 4)} SOL)`,
      );
    }

    return lines.join("\n");
  }

  async sendMorningPnlReport({ force = false, now = new Date() } = {}) {
    if (this.sendingMorningReport) return { sent: false, reason: "busy" };
    const day = force
      ? briefingDay(now, "00:00")
      : briefingDay(now, this.morningTime);
    if (!day) return { sent: false, reason: "before_schedule" };

    const cs = this.copyState;
    if (!force && cs.morningPnlReport?.date === day.date) {
      return { sent: false, reason: "already_sent" };
    }

    this.sendingMorningReport = true;
    try {
      const solUsd = await this.solPriceFn();
      const html = this.formatMorningPnlReport(day, solUsd);
      const res = await this.notifyFn(html);
      if (!res)
        return { sent: false, reason: "telegram_failed", date: day.date };
      if (!force) {
        this.commitCopyState({
          ...this.copyState,
          morningPnlReport: {
            date: day.date,
            sentAt: new Date().toISOString(),
          },
        });
      }
      return { sent: true, date: day.date, html };
    } finally {
      this.sendingMorningReport = false;
    }
  }

  getStatusSummary() {
    const cs = this.copyState;
    const open = Object.values(cs.openPositions || {}).filter(
      (p) => p.mode === this.copyConfig.mode,
    );
    const closed = (cs.closedPositions || []).filter(
      (p) => p.mode === this.copyConfig.mode,
    );
    const trades = (cs.trades || []).filter(
      (t) => t.mode === this.copyConfig.mode,
    );
    const totalPnl = closed.reduce(
      (sum, p) => sum + (p.realizedPnlSol || 0),
      0,
    );
    return {
      mode: this.copyConfig.mode,
      maxPosition: this.copyConfig.maxPosition,
      openCount: open.length,
      closedCount: closed.length,
      totalTrades: trades.length,
      totalRealizedPnlSol: Number(totalPnl.toFixed(6)),
      dryrunSolBalance:
        this.copyConfig.mode === "dryrun" ? cs.dryrunSolBalance : null,
      openPositions: open,
    };
  }
}
