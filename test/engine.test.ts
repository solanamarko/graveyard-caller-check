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
  // Independent check (Python, 03.12.2026): entry 1789759860 at 0.0003151373815720202. The 2x touch after 70 min
  // was a spike that closed below 2x, so it is not a fill. 126 min after entry one candle opens at 0.000351 and closes at
  // 0.0001337, below the stop (0.0001576): a rug inside one minute, so the stop fills at that close, not at the level.
  // Depth in 29,813.42, out 19,419.34, fees 0.4251, slippage 0.8418, pnl -58.4289. Filling at the level would show -51.01.
  assert.equal(t.status, "stop");
  assert.equal(t.entryT, 1789759860);
  assert.equal(t.exitT! - t.entryT!, 126 * 60);
  assert.equal(t.depthMethod, "constant_product");
  assert.equal(cents(t.entryDepthUsd!), 29813.42);
  assert.equal(cents(t.exitDepthUsd!), 19419.34);
  assert.equal(cents(t.feesUsd), 0.43);
  assert.equal(cents(t.slippageUsd), 0.84);
  assert.equal(cents(t.pnlUsd), -58.43);
  const atLevel = simulate(call("charm", at), pool, candles, DEFAULT_RULE, { ...DEFAULT_COSTS, stopFill: "level" });
  assert.equal(cents(atLevel.pnlUsd), -51.01);
  // the lenient reading (a spike to 2x counts) gives the earlier hand-checked +95.35
  const lenient = simulate(call("charm", at), pool, candles, DEFAULT_RULE, { ...DEFAULT_COSTS, tpFill: "touch" });
  assert.equal(lenient.status, "take_profit");
  assert.equal(lenient.exitT! - lenient.entryT!, 70 * 60);
  assert.equal(cents(lenient.pnlUsd), 95.35);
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
  // strict: on a constant-product pool the depth must move the result (a band that ignored depthScale would tie)
  assert.ok(r.band.shallowPools < r.summary.netReturn && r.summary.netReturn < r.band.deepPools);
  assert.ok(r.band.stopsAtLevel > r.summary.netReturn); // CHARM's stop candle closed below the stop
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

test("a take profit touched only by a spike is not a fill by default, and is under the lenient setting", () => {
  const cs = [k(60, 1, 1, 1, 1), k(120, 1, 2.5, 1, 1.2), k(180, 1.2, 1.2, 1.2, 1.2)];
  const strict = simulate(call("spike"), deepPool(true), cs, { ...DEFAULT_RULE, timeStopSec: 180 }, noCosts);
  assert.notEqual(strict.status, "take_profit");
  const lenient = simulate(call("spike"), deepPool(true), cs, { ...DEFAULT_RULE, timeStopSec: 180 }, { ...noCosts, tpFill: "touch" });
  assert.equal(lenient.status, "take_profit");
});

test("SOL price scaling: past depth of a SOL-quoted pool grows with the SOL price then, and only for SOL-quoted pools", async () => {
  const { parsePools: pp, solAt, solRatioFor } = await import("../src/data.ts");
  const pools = pp(JSON.parse(readFileSync("fixtures/charm-pools.json", "utf8")));
  const sol = pools.find((p) => p.dex === "pumpswap")!;
  assert.ok(sol.solNowUsd! > 0); // CHARM's PumpSwap pool is quoted in SOL
  const days = [k(0, 100, 100, 100, 140), k(86400, 140, 140, 140, 140)];
  assert.equal(solAt(days, 43200), 100); // the day's open: known at the start of the day, never its close (no look-ahead)
  assert.equal(solAt(days, 3 * 86400), null); // missing day: no guess
  const p = { ...sol, solNowUsd: 70 };
  assert.equal(solRatioFor(p, days, 86400 + 10), 2);
  assert.equal(solRatioFor({ ...sol, solNowUsd: undefined }, days, 86400 + 10), undefined); // USDC-quoted: no scaling
  const cs = [k(60, 1, 1, 1, 1), k(120, 1, 1.5, 1, 1.4), k(180, 1.4, 1.4, 1.4, 1.4)];
  const pool = { ...p, priceNowUsd: 1, reserveNowUsd: 20_000 };
  const r1 = simulate(call("s"), pool, cs, { ...DEFAULT_RULE, timeStopSec: 120 }, DEFAULT_COSTS, 1);
  const r2 = simulate(call("s"), pool, cs, { ...DEFAULT_RULE, timeStopSec: 120 }, DEFAULT_COSTS, 2);
  assert.ok(Math.abs(r2.entryDepthUsd! / r1.entryDepthUsd! - Math.SQRT2) < 1e-9);
  assert.ok(r2.slippageUsd < r1.slippageUsd);
});
