// CoinGecko onchain data: pro API with a key, or the public GeckoTerminal route without one.
// Answers are cached on disk by URL, so a rerun costs no calls and a demo works offline.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Candle, PoolSnapshot } from "./engine.ts";

const PRO = "https://pro-api.coingecko.com/api/v3/onchain";
const PUBLIC = "https://api.geckoterminal.com/api/v2";

export type Client = { get: (path: string) => Promise<any>; source: "pro" | "public"; calls: () => number };

export function makeClient(opts: { key?: string; cacheDir?: string; demoDir?: string; minGapMs?: number } = {}): Client {
  const key = opts.key ?? process.env.COINGECKO_API_KEY;
  const base = key ? PRO : PUBLIC;
  const cacheDir = opts.cacheDir ?? "cache";
  const gap = opts.minGapMs ?? (key ? 150 : 2500);
  let last = 0;
  let n = 0;
  mkdirSync(cacheDir, { recursive: true });
  async function get(path: string): Promise<any> {
    const name = createHash("sha1").update(path).digest("hex") + ".json";
    const file = join(cacheDir, name);
    if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8"));
    // recorded demo answers (committed in demo/cache): the demo runs with no key and no network
    if (opts.demoDir && existsSync(join(opts.demoDir, name))) return JSON.parse(readFileSync(join(opts.demoDir, name), "utf8"));
    for (let attempt = 0; attempt < 6; attempt++) {
      const wait = last + gap - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      last = Date.now();
      n++;
      const res = await fetch(base + path, { headers: { accept: "application/json", ...(key ? { "x-cg-pro-api-key": key } : {}) } });
      if (res.status === 429) { await new Promise((r) => setTimeout(r, 5000 * (attempt + 1))); continue; }
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`CoinGecko ${res.status} for ${path}`);
      const body = await res.json();
      writeFileSync(file, JSON.stringify({ path, body }));
      return { path, body };
    }
    throw new Error(`CoinGecko kept answering 429 for ${path}`);
  }
  return { get: async (p) => (await get(p))?.body ?? null, source: key ? "pro" : "public", calls: () => n };
}

export function parsePools(json: any): PoolSnapshot[] {
  return ((json?.data as any[]) ?? []).map((d) => {
    const a = d.attributes;
    return {
      address: a.address,
      dex: d.relationships?.dex?.data?.id ?? "unknown",
      createdAt: a.pool_created_at ? Math.floor(Date.parse(a.pool_created_at) / 1000) : null,
      reserveNowUsd: Number(a.reserve_in_usd ?? 0),
      volume24hUsd: Number(a.volume_usd?.h24 ?? 0),
      priceNowUsd: Number(a.base_token_price_usd ?? 0),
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
