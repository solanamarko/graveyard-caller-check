// CoinGecko client for Node: pro or Demo API with a key, or the public GeckoTerminal route without one.
// Answers are cached on disk by URL, so a rerun costs no calls and a demo works offline.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AuthError, type Client } from "./data.ts";
export { parsePools, parseOhlcv, choosePool, loadCall, runCheck, type Client } from "./data.ts";

const PRO = "https://pro-api.coingecko.com/api/v3/onchain";
const DEMO = "https://api.coingecko.com/api/v3/onchain";
const PUBLIC = "https://api.geckoterminal.com/api/v2";
const POOLS_TTL_SEC = 6 * 3600; // "alive today" must not come from a week-old answer

type Plan = "pro" | "demo" | "public";
const bases: Record<Plan, string> = { pro: PRO, demo: DEMO, public: PUBLIC };
const headerFor = (plan: Plan, key?: string): Record<string, string> =>
  plan === "pro" ? { "x-cg-pro-api-key": key! } : plan === "demo" ? { "x-cg-demo-api-key": key! } : {};

/**
 * COINGECKO_API_KEY with COINGECKO_PLAN=pro (Analyst and up, the default) or demo. A Demo key sent to the pro root is
 * answered with an error, so on that answer the client switches to the demo root once and says so.
 */
export function makeClient(opts: { key?: string; plan?: Plan; cacheDir?: string; demoDir?: string; minGapMs?: number } = {}): Client {
  const key = opts.key ?? process.env.COINGECKO_API_KEY ?? undefined;
  let plan: Plan = !key ? "public" : (opts.plan ?? (process.env.COINGECKO_PLAN === "demo" ? "demo" : "pro"));
  const cacheDir = opts.cacheDir ?? "cache";
  const gapFor = (p: Plan) => opts.minGapMs ?? (p === "pro" ? 150 : 2100);
  let last = 0;
  let n = 0;
  let switched = false;
  mkdirSync(cacheDir, { recursive: true });
  async function get(path: string): Promise<any> {
    const name = createHash("sha1").update(path).digest("hex") + ".json";
    const file = join(cacheDir, name);
    const nowSec = Date.now() / 1000;
    if (existsSync(file)) {
      const saved = JSON.parse(readFileSync(file, "utf8"));
      const fresh = !path.includes("/pools?") || (saved.at && nowSec - saved.at < POOLS_TTL_SEC);
      if (fresh) return saved;
    }
    // recorded demo answers (committed in demo/cache): the demo runs with no key and no network, as recorded
    if (opts.demoDir && existsSync(join(opts.demoDir, name))) return JSON.parse(readFileSync(join(opts.demoDir, name), "utf8"));
    for (let attempt = 0; attempt < 6; attempt++) {
      const wait = last + gapFor(plan) - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      last = Date.now();
      n++;
      const res = await fetch(bases[plan] + path, { headers: { accept: "application/json", ...headerFor(plan, key) } });
      if (res.status === 429) { await new Promise((r) => setTimeout(r, 5000 * (attempt + 1))); continue; }
      if (res.status === 404) return null;
      if ((res.status === 400 || res.status === 401 || res.status === 403) && plan === "pro" && !switched) {
        switched = true; plan = "demo"; // probably a Demo key on the pro root: try the demo root once
        console.error("CoinGecko refused the key on the pro root; trying it as a Demo key (set COINGECKO_PLAN=demo to skip this)");
        attempt--; continue;
      }
      if (res.status === 401 || res.status === 403 || (res.status === 400 && plan !== "public")) {
        throw new AuthError(`CoinGecko refused the API key (${res.status}). Check COINGECKO_API_KEY and COINGECKO_PLAN in .env.`);
      }
      if (!res.ok) throw new Error(`CoinGecko ${res.status} for ${path}`);
      const body = await res.json();
      const saved = { path, body, at: Math.floor(nowSec) };
      // a candle window that has not ended yet must not be cached: tomorrow it would look like a coin nobody traded
      const before = Number(/before_timestamp=(\d+)/.exec(path)?.[1] ?? 0);
      if (!before || before < nowSec - 120) writeFileSync(file, JSON.stringify(saved));
      return saved;
    }
    throw new Error(`CoinGecko kept answering 429 for ${path}`);
  }
  return { get: async (p) => (await get(p))?.body ?? null, get source() { return plan; }, calls: () => n } as Client;
}
