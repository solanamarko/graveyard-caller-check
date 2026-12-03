import { test } from "node:test";
import assert from "node:assert/strict";
import { runCheck, choosePool, AuthError, type Client } from "../src/data.ts";
import { simulate, DEFAULT_RULE, DEFAULT_COSTS, type PoolSnapshot } from "../src/engine.ts";

// A fake CoinGecko: answers by path, records every request. No network.
const A = "So11111111111111111111111111111111111111112".replace(/S/, "T"); // any base58 strings
const MINT1 = "4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R";
const MINT2 = "7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr";
const CURVE = "CurvePoo1111111111111111111111111111111111";
const GRAD = "GradPoo11111111111111111111111111111111111";
const OTHER = "OtherPoo1111111111111111111111111111111111";
const iso = (t: number) => new Date(t * 1000).toISOString();
const pool = (address: string, dex: string, created: number, reserve: number, vol: number) => ({
  attributes: { address, pool_created_at: iso(created), reserve_in_usd: String(reserve), volume_usd: { h24: String(vol) }, base_token_price_usd: "1" },
  relationships: { dex: { data: { id: dex } }, quote_token: { data: { id: "solana_USDC" } } },
});
const ohlcv = (rows: number[][]) => ({ data: { attributes: { ohlcv_list: rows.map((r) => [...r]).reverse() } } });
function fake(answers: Record<string, any>, fail: Record<string, Error> = {}): Client & { seen: string[] } {
  const seen: string[] = [];
  return { seen, source: "public", calls: () => seen.length, get: async (path: string) => {
    seen.push(path);
    for (const [k, e] of Object.entries(fail)) if (path.includes(k)) throw e;
    for (const [k, v] of Object.entries(answers)) if (path.includes(k)) return typeof v === "function" ? v(path) : v;
    return null;
  } };
}
const T0 = 1_790_000_000; // call time
const rule = { ...DEFAULT_RULE, takeProfit: null, stopLoss: null, timeStopSec: 3 * 3600 };
const flat = (from: number, to: number, px = 1) => { const r: number[][] = []; for (let t = from; t <= to; t += 60) r.push([t, px, px, px, px, 500]); return r; };

test("a pump.fun curve call whose token graduates continues on the new pool: a migration is not a dead coin", async () => {
  const gradAt = T0 + 1800;
  const c = fake({
    [`tokens/${MINT1}/pools`]: { data: [pool(CURVE, "pump-fun", T0 - 600, 0, 0), pool(GRAD, "pumpswap", gradAt, 50_000, 5_000)] },
    [`pools/${CURVE}/ohlcv`]: ohlcv(flat(T0 - 3600, gradAt - 60)), // curve candles stop at graduation
    [`pools/${GRAD}/ohlcv`]: ohlcv(flat(gradAt, T0 + 5 * 3600, 1.5)),
  });
  const r = await runCheck(c, [{ mint: MINT1, at: T0 }], rule, { nowSec: T0 + 86400 * 2 });
  const t = r.trades[0];
  assert.equal(t.status, "time_stop"); // without the continuation this was "no_exit" at -100%
  assert.ok(t.exitPx! >= 1.5 - 1e-9);
  assert.equal(r.pools[0]!.migratedTo, GRAD);
  assert.equal(t.alive, true); // the graduated pool is alive, so the token is
});

test("candles are paged back until the entry is covered, never cut at a fixed page count", async () => {
  const end = T0 + 3 * 3600 + 60 * 31 + 60 + 60;
  // pages of 1,000 candles only when the window is long: use a 20-hour hold so two pages are needed
  const longRule = { ...rule, timeStopSec: 20 * 3600 };
  const all = flat(T0 - 3600, T0 + 21 * 3600);
  const c = fake({
    [`tokens/${MINT1}/pools`]: { data: [pool(GRAD, "pumpswap", T0 - 86400, 50_000, 5_000)] },
    [`pools/${GRAD}/ohlcv`]: (path: string) => { const before = Number(/before_timestamp=(\d+)/.exec(path)![1]); return ohlcv(all.filter((k) => k[0] < before).slice(-1000)); },
  });
  const r = await runCheck(c, [{ mint: MINT1, at: T0 }], longRule, { nowSec: T0 + 86400 * 3 });
  assert.ok(c.seen.filter((p) => p.includes("ohlcv")).length >= 2);
  assert.equal(r.trades[0].status, "time_stop");
  assert.equal(r.trades[0].entryT, T0 + 60);
  void end;
});

test("a coin CoinGecko did not answer for is shown as not counted, and the band counts it as a loss", async () => {
  const c = fake({
    [`tokens/${MINT1}/pools`]: { data: [pool(GRAD, "pumpswap", T0 - 86400, 50_000, 5_000)] },
    [`pools/${GRAD}/ohlcv`]: ohlcv(flat(T0 - 3600, T0 + 4 * 3600)),
  }, { [`tokens/${MINT2}/pools`]: new Error("CoinGecko 500") });
  const r = await runCheck(c, [{ mint: MINT1, at: T0 }, { mint: MINT2, at: T0 }], rule, { nowSec: T0 + 86400 * 2 });
  assert.equal(r.trades[1].status, "fetch_failed");
  assert.equal(r.summary.fetchFailed, 1);
  assert.equal(r.summary.entered, 1);
  assert.ok(r.band.uncountedAsLosses < r.summary.netReturn - 0.4); // one of two coins at -100% pulls it down by about half
});

test("a refused API key stops the whole run instead of turning every coin into no data", async () => {
  const c = fake({}, { pools: new AuthError("CoinGecko refused the API key (401)") });
  await assert.rejects(runCheck(c, [{ mint: MINT1, at: T0 }], rule, { nowSec: T0 + 86400 }), AuthError);
});

test("the survivor test looks at every pool of the token, and a token called twice is marked", async () => {
  const c = fake({
    [`tokens/${MINT1}/pools`]: { data: [pool(GRAD, "pumpswap", T0 - 86400, 100, 0), pool(OTHER, "meteora", T0 + 86400, 80_000, 9_000)] },
    [`pools/${GRAD}/ohlcv`]: ohlcv(flat(T0 - 3600, T0 + 5 * 3600)),
  });
  const r = await runCheck(c, [{ mint: MINT1, at: T0 }, { mint: MINT1, at: T0 + 600 }], rule, { nowSec: T0 + 86400 * 2 });
  assert.equal(r.trades[0].alive, true); // the replayed pool is dead, the token lives on another pool
  assert.match(r.trades[1].label!, /again, see Call 1/);
});

test("pool choice never uses a pool created after the call, and prefers a dated pool over an undated one", () => {
  const p = (address: string, dex: string, createdAt: number | null): PoolSnapshot => ({ address, dex, createdAt, reserveNowUsd: 1, volume24hUsd: 1, priceNowUsd: 1 });
  assert.equal(choosePool([p("late", "pumpswap", T0 + 1)], T0), null);
  assert.equal(choosePool([p("undated", "pumpswap", null), p("dated", "pumpswap", T0 - 10)], T0)!.address, "dated");
  assert.equal(choosePool([p("curve", "pump-fun", T0 - 100), p("grad", "raydium", T0 - 50)], T0)!.address, "grad");
});

test("a time stop sells at the close of the last candle before the exit time", () => {
  const P: PoolSnapshot = { address: "P", dex: "meteora", createdAt: 0, reserveNowUsd: 1, volume24hUsd: 0, priceNowUsd: 1 };
  const cs = [[60, 1, 1, 1, 1], [120, 1, 1.3, 1, 1.2], [180, 1.2, 1.25, 1.1, 1.15], [240, 9, 9, 9, 9]].map(([t, o, h, l, c]) => ({ t, o, h, l, c, v: 1000 }));
  const t = simulate({ id: "x", mint: "x", at: 0 }, P, cs, { ...rule, timeStopSec: 180 }, { ...DEFAULT_COSTS, nowSec: 1e10 });
  assert.equal(t.status, "time_stop");
  assert.equal(t.exitPx, 1.15); // not the 9 that printed after the exit time, not a high
});

test("a stop inside a crash candle fills at the close when the candle closes below the stop", () => {
  const P: PoolSnapshot = { address: "P", dex: "meteora", createdAt: 0, reserveNowUsd: 1, volume24hUsd: 0, priceNowUsd: 1 };
  const cs = [[60, 1, 1, 1, 1], [120, 1, 1, 0.01, 0.02]].map(([t, o, h, l, c]) => ({ t, o, h, l, c, v: 1000 }));
  const worse = simulate({ id: "r", mint: "r", at: 0 }, P, cs, DEFAULT_RULE, { ...DEFAULT_COSTS, nowSec: 1e10 });
  const level = simulate({ id: "r", mint: "r", at: 0 }, P, cs, DEFAULT_RULE, { ...DEFAULT_COSTS, nowSec: 1e10, stopFill: "level" });
  assert.equal(worse.exitPx, 0.02);
  assert.equal(level.exitPx, 0.5);
});
