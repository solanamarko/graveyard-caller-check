// CoinGecko onchain data to backtest inputs. No Node imports: the same file runs on the local server and in the browser.
import { backtest, DEFAULT_COSTS, DEFAULT_RULE, type Candle, type Costs, type Input, type PoolSnapshot, type Rule } from "./engine.ts";

export type Client = { get: (path: string) => Promise<any>; source: "pro" | "public"; calls: () => number };

export const SOL_MINT = "So11111111111111111111111111111111111111112";
// Raydium SOL/USDC, the deepest SOL pool: its day candles give the SOL price at any call time
export const SOL_USDC_POOL = "58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2";
export const MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/; // base58 Solana address
export const MAX_CALLS = 100;

export function parsePools(json: any): PoolSnapshot[] {
  return ((json?.data as any[]) ?? []).map((d) => {
    const a = d.attributes;
    const quoteIsSol = d.relationships?.quote_token?.data?.id === `solana_${SOL_MINT}`;
    return {
      address: a.address,
      dex: d.relationships?.dex?.data?.id ?? "unknown",
      createdAt: a.pool_created_at ? Math.floor(Date.parse(a.pool_created_at) / 1000) : null,
      reserveNowUsd: Number(a.reserve_in_usd ?? 0),
      volume24hUsd: Number(a.volume_usd?.h24 ?? 0),
      priceNowUsd: Number(a.base_token_price_usd ?? 0),
      solNowUsd: quoteIsSol ? Number(a.quote_token_price_usd ?? 0) || undefined : undefined,
    };
  });
}

export function parseOhlcv(json: any): Candle[] {
  const rows: number[][] = json?.data?.attributes?.ohlcv_list ?? [];
  return rows.map(([t, o, h, l, c, v]) => ({ t, o, h, l, c, v })).sort((a, b) => a.t - b.t);
}

/**
 * Which pool a buyer would have used at call time: pools created after the call are out;
 * a graduated pool (any DEX but the pump.fun curve) beats the curve; then the earliest created.
 */
export function choosePool(pools: PoolSnapshot[], at: number): PoolSnapshot | null {
  const open = pools.filter((p) => p.createdAt === null || p.createdAt <= at);
  if (!open.length) return null;
  const graduated = open.filter((p) => p.dex !== "pump-fun");
  const pick = (graduated.length ? graduated : open).sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
  return pick[0];
}

/** Pool list plus minute candles covering one hour before the call to the end of the hold window. */
export async function loadCall(client: Client, mint: string, at: number, windowSec: number) {
  const pools = parsePools(await client.get(`/networks/solana/tokens/${encodeURIComponent(mint)}/pools?page=1`));
  const pool = choosePool(pools, at);
  if (!pool) return { pool: null, candles: [] as Candle[] };
  const candles: Candle[] = [];
  let before = at + windowSec + 60;
  for (let page = 0; page < 5; page++) {
    const got = parseOhlcv(await client.get(`/networks/solana/pools/${encodeURIComponent(pool.address)}/ohlcv/minute?aggregate=1&limit=1000&currency=usd&before_timestamp=${Math.floor(before)}`));
    candles.unshift(...got.filter((k) => !candles.some((x) => x.t === k.t)));
    if (got.length < 1000 || got[0].t <= at - 3600) break;
    before = got[0].t;
  }
  return { pool, candles: candles.filter((k) => k.t >= at - 3600 && k.t <= at + windowSec + 60) };
}

/** SOL day candles up to the day after the latest call: one request covers about 1,000 days of calls. */
export async function solHistory(client: Client, latestAt: number): Promise<Candle[]> {
  const before = Math.ceil((latestAt + 86400) / 86400) * 86400;
  return parseOhlcv(await client.get(`/networks/solana/pools/${SOL_USDC_POOL}/ohlcv/day?aggregate=1&limit=1000&currency=usd&before_timestamp=${before}`));
}

/** SOL price at time t, read along the day candle that contains it (open to close). Null when the day is missing. */
export function solAt(days: Candle[], t: number): number | null {
  const k = days.find((d) => d.t <= t && t < d.t + 86400);
  if (!k) return null;
  return k.o + (k.c - k.o) * ((t - k.t) / 86400);
}

/**
 * The pool reserve CoinGecko reports today is priced at today's SOL. When the pool's quote is SOL, past depth in dollars
 * also scales with the SOL price then: ratio = SOL at the call / SOL in the pool answer. Otherwise 1.
 */
export function solRatioFor(pool: PoolSnapshot | null, days: Candle[], at: number): number | undefined {
  if (!pool?.solNowUsd) return undefined;
  const then = solAt(days, at);
  return then ? then / pool.solNowUsd : undefined;
}

export type CallIn = { mint: unknown; at: unknown; label?: unknown };

/** Checks the calls, loads each from CoinGecko, and runs the backtest. Shared by the server, the CLI and the browser. */
export async function runCheck(client: Client, raw: CallIn[], ruleIn: Partial<Rule> = {}, opts: { costs?: Partial<Costs>; maxCalls?: number; nowSec?: number; onProgress?: (done: number, total: number) => void } = {}) {
  const rule: Rule = { ...DEFAULT_RULE, ...ruleIn };
  const now = opts.nowSec ?? Date.now() / 1000;
  const calls = raw.slice(0, opts.maxCalls ?? MAX_CALLS).map((c, i) => {
    const mint = String(c?.mint ?? "");
    const at = Math.floor(Number(c?.at));
    if (!MINT.test(mint)) throw new Error(`call ${i + 1}: not a Solana token address`);
    if (!Number.isFinite(at) || at < 1.5e9 || at > now) throw new Error(`call ${i + 1}: bad call time`);
    return { id: String(i + 1), mint, at, label: typeof c?.label === "string" && c.label ? c.label.slice(0, 40) : `Call ${i + 1}` };
  });
  const window = rule.entryDelaySec + rule.maxEntryWaitSec + rule.timeStopSec;
  const inputs: Input[] = [];
  for (const c of calls) {
    try {
      const { pool, candles } = await loadCall(client, c.mint, c.at, window);
      inputs.push({ call: c, pool, candles });
    } catch {
      inputs.push({ call: c, pool: null, candles: [] });
    }
    opts.onProgress?.(inputs.length, calls.length);
  }
  let solDays: Candle[] = [];
  if (inputs.some((x) => x.pool?.solNowUsd)) {
    try { solDays = await solHistory(client, Math.max(...calls.map((c) => c.at))); } catch { solDays = []; }
  }
  for (const x of inputs) x.solRatio = solRatioFor(x.pool, solDays, x.call.at);
  const r = backtest(inputs, rule, { ...DEFAULT_COSTS, ...(opts.costs ?? {}) });
  // a light price series per call for the chart: closes from 10 minutes before the call to the end of the hold window
  const series = inputs.map((x) => x.candles.filter((k) => k.t >= x.call.at - 600 && k.t <= x.call.at + rule.timeStopSec + rule.maxEntryWaitSec).map((k) => [k.t, k.c]));
  const solAdjusted = inputs.filter((x) => x.solRatio !== undefined).length;
  return { source: client.source, ...r, series, solAdjusted };
}
