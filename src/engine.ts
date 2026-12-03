// Graveyard backtest engine. Pure functions, no I/O.
// Every assumption that can move a result is a parameter, and the report prints it.

export type Candle = { t: number; o: number; h: number; l: number; c: number; v: number }; // t = minute start (unix s), prices in USD, v = USD volume

export type Call = { id: string; mint: string; at: number; label?: string };

export type PoolSnapshot = {
  address: string;
  dex: string;
  createdAt: number | null; // unix s
  reserveNowUsd: number;
  volume24hUsd: number;
  priceNowUsd: number; // base token price now, for the constant-product back-calculation of past depth
  solNowUsd?: number; // SOL price in the same pool answer, when the pool's quote is SOL (scales past depth with the SOL price)
  tokenAlive?: boolean; // survivor test on the token: alive if ANY of its pools passes (set by the data layer)
  migratedTo?: string; // pump.fun curve call whose token graduated inside the window: candles continue on this pool
};

export type Rule = {
  entryDelaySec: number; // how long after the call you buy
  maxEntryWaitSec: number; // no trade within this window after the delay: not entered
  takeProfit: number | null; // multiple of entry price, e.g. 2 = sell at 2x
  stopLoss: number | null; // fraction lost, e.g. 0.5 = sell at minus 50%
  timeStopSec: number; // sell after this long if nothing fired
  sizeUsd: number; // dollars per call
};

export type Costs = {
  dexFeePct: Record<string, number>; // per side, by DEX id; "default" used otherwise
  txCostUsd: number; // per side: priority fee plus network fee
  depthFloorUsd: number; // the pool is never assumed shallower than this
  depthVolFactor: number; // fallback for pools that are not constant product: depth = factor x USD volume of the previous 60 minutes
  depthVolCapUsd: number; // the fallback is capped here, because memecoin volume turns a pool over many times an hour
  depthScale: number; // 1 = base case; 0.5 and 2 give the sensitivity band
  deadAfterSec: number; // no trade for this long before the exit time: treated as unsellable
  noExit: "zero" | "lastPrice"; // how an unsellable position is valued
  tpFill: "close" | "touch"; // close: the candle must close at or above the take profit; touch: a spike to it is enough
  stopFill: "worse" | "level"; // worse: a candle that closes below the stop fills at its close (a rug); level: always at the stop
  nowSec?: number; // a hold window that has not ended by now is "open" and left out (defaults to the clock)
};

export type Status = "take_profit" | "stop" | "time_stop" | "no_exit" | "open" | "not_entered" | "no_data" | "fetch_failed";

export type Trade = {
  callId: string;
  calledAt: number;
  label?: string;
  mint: string;
  pool?: string;
  dex?: string;
  status: Status;
  entryT?: number;
  entryPx?: number;
  exitT?: number;
  exitPx?: number;
  priceMove?: number; // exitPx / entryPx - 1, before costs
  feesUsd: number;
  slippageUsd: number;
  txUsd: number;
  pnlUsd: number; // what the trade made after every cost; minus sizeUsd at worst
  netReturn: number; // pnlUsd / sizeUsd
  entryDepthUsd?: number;
  exitDepthUsd?: number;
  depthMethod?: DepthMethod;
  alive: boolean; // pool still alive today (the survivor test)
  note?: string;
};

export const DEFAULT_RULE: Rule = {
  entryDelaySec: 60,
  maxEntryWaitSec: 30 * 60,
  takeProfit: 2,
  stopLoss: 0.5,
  timeStopSec: 6 * 3600,
  sizeUsd: 100,
};

export const DEFAULT_COSTS: Costs = {
  dexFeePct: { pumpswap: 0.3, "pump-fun": 1.0, raydium: 0.25, "raydium-clmm": 0.25, meteora: 0.25, orca: 0.3, default: 0.3 },
  txCostUsd: 0.1,
  depthFloorUsd: 2000,
  depthVolFactor: 0.05,
  depthVolCapUsd: 50_000,
  depthScale: 1,
  deadAfterSec: 3600,
  noExit: "zero",
  tpFill: "close",
  stopFill: "worse",
};

export const ALIVE_MIN_RESERVE_USD = 10_000;
export const ALIVE_MIN_VOLUME24_USD = 1_000;

export function poolAlive(p: PoolSnapshot): boolean {
  return p.reserveNowUsd >= ALIVE_MIN_RESERVE_USD && p.volume24hUsd >= ALIVE_MIN_VOLUME24_USD;
}

/** Alive today: the token still trades somewhere (any of its pools passes), not only the pool the call was replayed on. */
export function isAlive(p: PoolSnapshot): boolean {
  return p.tokenAlive ?? poolAlive(p);
}

// Pools where liquidity is locked or burned at creation, so k only grows by fees: the pool's reserve today
// gives its reserve at any past price. PumpSwap pools from pump.fun graduations burn their LP tokens.
export const CONSTANT_PRODUCT_DEXES = new Set(["pumpswap", "raydium"]);

export type DepthMethod = "constant_product" | "volume_fallback";

/**
 * Assumed total pool depth (both sides, USD) when the price was px.
 * Constant-product pools: reserve(t) = reserve_now x sqrt(px / price_now) x sqrt(solThen / solNow).
 * k grows a little with fees, so this slightly overstates past depth; a rug that pulled liquidity makes it understate.
 * Other pools: a share of the previous hour's volume, capped. Marked as the rougher estimate in the report.
 */
export function depthAt(candles: Candle[], t: number, px: number, pool: PoolSnapshot, costs: Costs, solRatio = 1): { usd: number; method: DepthMethod } {
  if (CONSTANT_PRODUCT_DEXES.has(pool.dex) && pool.priceNowUsd > 0 && pool.reserveNowUsd > 0) {
    const usd = pool.reserveNowUsd * Math.sqrt(px / pool.priceNowUsd) * Math.sqrt(solRatio);
    return { usd: Math.max(costs.depthFloorUsd, usd) * costs.depthScale, method: "constant_product" };
  }
  let vol = 0;
  for (const k of candles) if (k.t < t && k.t >= t - 3600) vol += k.v;
  const usd = Math.min(costs.depthVolCapUsd, costs.depthVolFactor * vol);
  return { usd: Math.max(costs.depthFloorUsd, usd) * costs.depthScale, method: "volume_fallback" };
}

/** Constant-product buy: spend usd (after fee) into a pool whose quote side is depth/2. Returns tokens received. */
export function cpBuy(usd: number, midPx: number, depthUsd: number): number {
  const q = depthUsd / 2;
  return usd / (midPx * (1 + usd / q));
}

/** Constant-product sell: tokens worth value at mid price into a quote side of depth/2. Returns USD received before fee. */
export function cpSell(valueAtMid: number, depthUsd: number): number {
  const q = depthUsd / 2;
  return valueAtMid / (1 + valueAtMid / q);
}

function feeFor(dex: string | undefined, costs: Costs): number {
  const pct = (dex && costs.dexFeePct[dex]) ?? costs.dexFeePct.default;
  return pct / 100;
}

/**
 * Replay one call on one pool's minute candles.
 * Fills are conservative on purpose:
 * - entry at the OPEN of the first candle that starts at or after call time + delay (never a price from before the signal);
 * - inside a candle, if both the stop and the take profit are touched, the stop is assumed first;
 * - a candle that opens beyond a level fills at its open (gaps are not filled at the level);
 * - a take profit counts only if the candle closes at or above it (wicks are not fills); a stop counts on a wick,
 *   and if that candle also CLOSES below the stop (a rug), it fills at the close, not at the level;
 * - at the exit time, if nobody traded for deadAfterSec, the position counts as unsellable (zero by default).
 */
export function simulate(call: Call, pool: PoolSnapshot | null, candlesIn: Candle[], rule: Rule, costs: Costs, solRatio = 1): Trade {
  const base: Trade = { callId: call.id, calledAt: call.at, label: call.label, mint: call.mint, status: "no_data", feesUsd: 0, slippageUsd: 0, txUsd: 0, pnlUsd: 0, netReturn: 0, alive: pool ? isAlive(pool) : false };
  if (!pool || candlesIn.length === 0) return { ...base, note: "no pool or no candles" };
  base.pool = pool.address;
  base.dex = pool.dex;
  const candles = [...candlesIn].sort((a, b) => a.t - b.t);
  const signal = call.at + rule.entryDelaySec;
  const ei = candles.findIndex((k) => k.t >= signal);
  if (ei < 0 || candles[ei].t > signal + rule.maxEntryWaitSec) {
    return { ...base, status: "not_entered", note: "no trade in the entry window" };
  }
  const fee = feeFor(pool.dex, costs);
  const entry = candles[ei];
  const entryPx = entry.o;
  if (!(entryPx > 0) || !Number.isFinite(entryPx)) return { ...base, status: "no_data", note: "no usable price at entry" };
  const ed = depthAt(candles, entry.t, entryPx, pool, costs, solRatio);
  const entryDepth = ed.usd;
  const spend = rule.sizeUsd - costs.txCostUsd; // tx cost paid from the size
  const feeIn = spend * fee;
  const tokens = cpBuy(spend - feeIn, entryPx, entryDepth);
  const slipIn = spend - feeIn - tokens * entryPx;

  const tpPx = rule.takeProfit ? entryPx * rule.takeProfit : Infinity;
  const slPx = rule.stopLoss ? entryPx * (1 - rule.stopLoss) : -Infinity;
  const end = entry.t + rule.timeStopSec;

  let status: Status = "time_stop";
  let exitPx: number | undefined;
  let exitT: number | undefined;
  let lastTradeT = entry.t;
  let lastClose = entry.c;
  for (let i = ei; i < candles.length; i++) {
    const k = candles[i];
    if (k.t >= end) break;
    const first = i === ei;
    if (!first && k.o <= slPx) { status = "stop"; exitPx = k.o; exitT = k.t; break; }
    if (!first && k.o >= tpPx) { status = "take_profit"; exitPx = k.o; exitT = k.t; break; }
    if (k.l <= slPx) { status = "stop"; exitPx = costs.stopFill === "worse" && k.c < slPx ? k.c : slPx; exitT = k.t; break; }
    // a take profit needs the candle to CLOSE at or above the level: a one-candle spike (often a sandwich) is not a fill you could get
    if (k.h >= tpPx && (costs.tpFill === "touch" || k.c >= tpPx)) { status = "take_profit"; exitPx = tpPx; exitT = k.t; break; }
    lastTradeT = k.t;
    lastClose = k.c;
  }

  if (exitPx === undefined && end > (costs.nowSec ?? Date.now() / 1000)) {
    return { ...base, status: "open", entryT: entry.t, entryPx, note: "hold window not over yet" };
  }
  if (exitPx === undefined) {
    // time stop: sell at the exit time if anyone was still trading in the hour before it
    exitT = end;
    const quietSec = end - lastTradeT;
    if (quietSec > costs.deadAfterSec) {
      status = "no_exit";
      if (costs.noExit === "zero") {
        return { ...base, status, entryT: entry.t, entryPx, exitT: end, exitPx: 0, priceMove: -1, feesUsd: feeIn, slippageUsd: slipIn, txUsd: costs.txCostUsd, pnlUsd: -rule.sizeUsd, netReturn: -1, entryDepthUsd: entryDepth, depthMethod: ed.method, note: `no trade for ${Math.round(quietSec / 60)} min before the exit time` };
      }
    }
    exitPx = lastClose;
  }

  const exitDepth = depthAt(candles, exitT!, exitPx!, pool, costs, solRatio).usd;
  const valueAtMid = tokens * exitPx!;
  const gross = cpSell(valueAtMid, exitDepth);
  const slipOut = valueAtMid - gross;
  const feeOut = gross * fee;
  const proceeds = gross - feeOut - costs.txCostUsd;
  const pnl = proceeds - rule.sizeUsd;
  return {
    ...base,
    status,
    entryT: entry.t,
    entryPx,
    exitT,
    exitPx,
    priceMove: exitPx! / entryPx - 1,
    feesUsd: feeIn + feeOut,
    slippageUsd: slipIn + slipOut,
    txUsd: 2 * costs.txCostUsd,
    pnlUsd: pnl,
    netReturn: pnl / rule.sizeUsd,
    entryDepthUsd: entryDepth,
    exitDepthUsd: exitDepth,
    depthMethod: ed.method,
  };
}

export type Summary = {
  calls: number;
  entered: number;
  notEntered: number;
  open: number; // hold window still running: left out
  noData: number;
  fetchFailed: number; // CoinGecko did not answer for these: not counted, and shown
  takeProfit: number;
  stops: number;
  timeStops: number;
  noExit: number;
  deadNow: number; // entered coins whose pool is not alive today
  pnlUsd: number;
  invested: number;
  netReturn: number; // every entered coin counted
  survivorsEntered: number;
  survivorsNetReturn: number | null; // only coins alive today: what a survivors-only backtest shows
  survivorshipGapPts: number | null; // percentage points
  feesUsd: number;
  slippageUsd: number;
  txUsd: number;
};

export function summarize(trades: Trade[], rule: Rule): Summary {
  const entered = trades.filter((t) => t.status !== "not_entered" && t.status !== "no_data" && t.status !== "open" && t.status !== "fetch_failed");
  const surv = entered.filter((t) => t.alive);
  const sum = (xs: Trade[], f: (t: Trade) => number) => xs.reduce((a, t) => a + f(t), 0);
  const invested = entered.length * rule.sizeUsd;
  const pnl = sum(entered, (t) => t.pnlUsd);
  const netReturn = invested ? pnl / invested : 0;
  const survRet = surv.length ? sum(surv, (t) => t.pnlUsd) / (surv.length * rule.sizeUsd) : null;
  return {
    calls: trades.length,
    entered: entered.length,
    notEntered: trades.filter((t) => t.status === "not_entered").length,
    open: trades.filter((t) => t.status === "open").length,
    noData: trades.filter((t) => t.status === "no_data").length,
    fetchFailed: trades.filter((t) => t.status === "fetch_failed").length,
    takeProfit: entered.filter((t) => t.status === "take_profit").length,
    stops: entered.filter((t) => t.status === "stop").length,
    timeStops: entered.filter((t) => t.status === "time_stop").length,
    noExit: entered.filter((t) => t.status === "no_exit").length,
    deadNow: entered.filter((t) => !t.alive).length,
    pnlUsd: pnl,
    invested,
    netReturn,
    survivorsEntered: surv.length,
    survivorsNetReturn: survRet,
    survivorshipGapPts: survRet === null ? null : (survRet - netReturn) * 100,
    feesUsd: sum(entered, (t) => t.feesUsd),
    slippageUsd: sum(entered, (t) => t.slippageUsd),
    txUsd: sum(entered, (t) => t.txUsd),
  };
}

export type Input = { call: Call; pool: PoolSnapshot | null; candles: Candle[]; solRatio?: number; failed?: string }; // solRatio = SOL price at the call / SOL price now; failed = CoinGecko did not answer

/** Base case plus the sensitivity band: pool depth halved and doubled, unsellable at last price, spikes and stops at the level, unpriced coins as losses. */
export function backtest(inputs: Input[], rule: Rule = DEFAULT_RULE, costs: Costs = DEFAULT_COSTS) {
  const run = (c: Costs) => {
    const trades = inputs.map((x): Trade => x.failed
      ? { callId: x.call.id, calledAt: x.call.at, label: x.call.label, mint: x.call.mint, status: "fetch_failed", feesUsd: 0, slippageUsd: 0, txUsd: 0, pnlUsd: 0, netReturn: 0, alive: false, note: x.failed }
      : simulate(x.call, x.pool, x.candles, rule, c, x.solRatio ?? 1));
    return { trades, summary: summarize(trades, rule) };
  };
  const base = run(costs);
  return {
    rule,
    costs,
    ...base,
    band: {
      shallowPools: run({ ...costs, depthScale: costs.depthScale * 0.5 }).summary.netReturn,
      deepPools: run({ ...costs, depthScale: costs.depthScale * 2 }).summary.netReturn,
      sellableAtLastPrice: run({ ...costs, noExit: "lastPrice" }).summary.netReturn,
      takeProfitOnSpikes: run({ ...costs, tpFill: "touch" }).summary.netReturn,
      stopsAtLevel: run({ ...costs, stopFill: "level" }).summary.netReturn,
      // the coins we could not price (no pool, no candles, no answer) counted as total losses instead of left out
      uncountedAsLosses: (() => {
        const s = base.summary;
        const n = s.noData + s.fetchFailed;
        const inv = s.invested + n * rule.sizeUsd;
        return inv ? (s.pnlUsd - n * rule.sizeUsd) / inv : 0;
      })(),
    },
  };
}
