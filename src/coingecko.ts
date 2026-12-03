// CoinGecko client for Node: pro API with a key, or the public GeckoTerminal route without one.
// Answers are cached on disk by URL, so a rerun costs no calls and a demo works offline.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Client } from "./data.ts";
export { parsePools, parseOhlcv, choosePool, loadCall, runCheck, type Client } from "./data.ts";

const PRO = "https://pro-api.coingecko.com/api/v3/onchain";
const PUBLIC = "https://api.geckoterminal.com/api/v2";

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
