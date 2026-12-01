import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { backtest, simulate, summarize, DEFAULT_COSTS, DEFAULT_RULE, type Candle, type PoolSnapshot, type Costs } from "../src/engine.ts";
import { parsePools, parseOhlcv, choosePool } from "../src/coingecko.ts";

const cents = (x: number) => Math.round(x * 100) / 100;

// A pool that uses the volume fallback (no constant-product back-calculation), very deep, so costs are tiny and predictable.
const deepPool = (alive: boolean): PoolSnapshot => ({ address: "P", dex: "meteora", createdAt: 0, reserveNowUsd: alive ? 50_000 : 100, volume24hUsd: alive ? 5_000 : 0, priceNowUsd: 1 });
const noCosts: Costs = { ...DEFAULT_COSTS, dexFeePct: { default: 0 }, txCostUsd: 0, depthFloorUsd: 1e15, depthVolCapUsd: 1e15 };
const k = (t: number, o: number, h: number, l: number, c: number, v = 1000): Candle => ({ t, o, h, l, c, v });
const call = (id: string, at = 0) => ({ id, mint: id, at });

test("CHARM, real CoinGecko candles: matches the hand calculation to the cent", () => {
  const at = 1789759756;
  const pool = choosePool(parsePools(JSON.parse(readFileSync("fixtures/charm-pools.json", "utf8"))), at)!;
  const candles = parseOhlcv(JSON.parse(readFileSync("fixtures/charm-ohlcv-minute.json", "utf8")));
  assert.equal(pool.dex, "pumpswap"); // graduated pool beats the pump.fun curve
  const t = simulate(call("charm", at), pool, candles, DEFAULT_RULE, DEFAULT_COSTS);
  // Independent check (Python, 01.12.2026): entry 1789759860 at 0.0003151373815720202, 2x touched 70 min later,
  // depth in 29,813.42, out 42,162.54, fees 0.8878, slippage 2.5012, pnl 95.3502.
  assert.equal(t.status, "take_profit");
  assert.equal(t.entryT, 1789759860);
  assert.equal(t.exitT! - t.entryT!, 70 * 60);
  assert.equal(t.depthMethod, "constant_product");
  assert.equal(cents(t.entryDepthUsd!), 29813.42);
  assert.equal(cents(t.exitDepthUsd!), 42162.54);
  assert.equal(cents(t.feesUsd), 0.89);
  assert.equal(cents(t.slippageUsd), 2.5);
  assert.equal(cents(t.pnlUsd), 95.35);
  assert.equal(t.alive, false); // reserve today $2,546: counted as dead
});

test("no look-ahead: the candle that started before the signal is never the entry", () => {
  // call at 100 s, delay 60 s: signal 160. The candle starting at 120 began before the signal.
  const cs = [k(120, 1, 1, 1, 1), k(180, 2, 2, 2, 2), k(240, 2, 2, 2, 2)];
  const t = simulate(call("a", 100), deepPool(true), cs, { ...DEFAULT_RULE, takeProfit: null, stopLoss: null, timeStopSec: 120 }, noCosts);
  assert.equal(t.entryT, 180);
  assert.equal(t.entryPx, 2);
});

test("stop is assumed first when one candle touches both levels", () => {
  const cs = [k(60, 1, 1, 1, 1), k(120, 1, 2.5, 0.4, 1)];
  const t = simulate(call("b"), deepPool(true), cs, DEFAULT_RULE, noCosts);
  assert.equal(t.status, "stop");
  assert.equal(t.exitPx, 0.5);
});

test("a gap below the stop fills at the open, not at the stop level", () => {
  const cs = [k(60, 1, 1, 1, 1), k(120, 0.2, 0.25, 0.1, 0.2)];
  const t = simulate(call("c"), deepPool(true), cs, DEFAULT_RULE, noCosts);
  assert.equal(t.status, "stop");
  assert.equal(t.exitPx, 0.2);
  assert.ok(Math.abs(t.netReturn - -0.8) < 1e-6);
});

test("with no costs and an infinitely deep pool the net return equals the price move", () => {
  const cs = [k(60, 1, 1, 1, 1), k(120, 1, 2.1, 1, 2)];
  const t = simulate(call("d"), deepPool(true), cs, DEFAULT_RULE, noCosts);
  assert.equal(t.status, "take_profit");
  assert.ok(Math.abs(t.netReturn - 1) < 1e-6);
});

test("costs always make the result worse than the price move", () => {
  const cs = [k(60, 1, 1, 1, 1), k(120, 1, 2.1, 1, 2)];
  const t = simulate(call("e"), deepPool(true), cs, DEFAULT_RULE, DEFAULT_COSTS);
  assert.ok(t.netReturn < t.priceMove!);
  assert.ok(t.feesUsd > 0 && t.slippageUsd > 0);
});

test("CONTROL: a coin nobody traded after entry is counted as a total loss, never skipped", () => {
  const dead = [k(60, 1, 1, 1, 1)]; // one candle, then silence for the whole hold window
  const t = simulate(call("dead"), deepPool(false), dead, DEFAULT_RULE, DEFAULT_COSTS);
  assert.equal(t.status, "no_exit");
  assert.equal(t.netReturn, -1);
  const s = summarize([t], DEFAULT_RULE);
  assert.equal(s.entered, 1); // in the denominator
  assert.equal(s.netReturn, -1);
});

test("CONTROL: the survivorship gap is zero on a survivors-only list and positive once a dead coin is added", () => {
  const winner = { call: call("w"), pool: deepPool(true), candles: [k(60, 1, 1, 1, 1), k(120, 1, 2.1, 1, 2)] };
  const loser = { call: call("l"), pool: deepPool(false), candles: [k(60, 1, 1, 1, 1)] };
  const survivorsOnly = backtest([winner], DEFAULT_RULE, noCosts).summary;
  const everyone = backtest([winner, loser], DEFAULT_RULE, noCosts).summary;
  assert.equal(survivorsOnly.survivorshipGapPts, 0);
  assert.ok(everyone.survivorshipGapPts! > 0);
  assert.ok(Math.abs(everyone.netReturn - 0) < 1e-6); // +100% and -100% on equal size
  assert.ok(Math.abs(everyone.survivorsNetReturn! - 1) < 1e-6);
});

test("the band: shallower pools never look better than deeper ones", () => {
  const at = 1789759756;
  const pool = choosePool(parsePools(JSON.parse(readFileSync("fixtures/charm-pools.json", "utf8"))), at)!;
  const candles = parseOhlcv(JSON.parse(readFileSync("fixtures/charm-ohlcv-minute.json", "utf8")));
  const r = backtest([{ call: call("charm", at), pool, candles }]);
  assert.ok(r.band.shallowPools <= r.summary.netReturn && r.summary.netReturn <= r.band.deepPools);
});

test("no trade inside the entry window: not entered and not counted", () => {
  const cs = [k(60 + 3600, 1, 1, 1, 1)];
  const t = simulate(call("late"), deepPool(true), cs, DEFAULT_RULE, DEFAULT_COSTS);
  assert.equal(t.status, "not_entered");
  assert.equal(summarize([t], DEFAULT_RULE).entered, 0);
});

test("a call whose hold window has not ended yet is open and left out, not counted as unsellable", () => {
  const cs = [k(60, 1, 1, 1, 1)];
  const t = simulate(call("fresh"), deepPool(true), cs, DEFAULT_RULE, { ...DEFAULT_COSTS, nowSec: 600 });
  assert.equal(t.status, "open");
  const s = summarize([t], DEFAULT_RULE);
  assert.equal(s.entered, 0);
  assert.equal(s.open, 1);
});
