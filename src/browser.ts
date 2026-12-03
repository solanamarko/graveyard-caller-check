// Browser client for the static site: no server. Calls CoinGecko from the visitor's own browser: the Demo API when the
// visitor pastes their own Demo key (kept in their browser), else the public onchain route (GeckoTerminal), each with
// the visitor's own rate limit. Recorded demo answers load first.
import { runCheck, AuthError, type Client } from "./data.ts";
import { walletBuys } from "./wallet.ts";

const PUBLIC = "https://api.geckoterminal.com/api/v2";
const DEMO = "https://api.coingecko.com/api/v3/onchain";
const GAP_MS = 2100; // the public route allows about 30 calls a minute per visitor

async function sha1(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function browserClient(key = "", demoBase = "demo/cache/"): Client {
  const base = key ? DEMO : PUBLIC;
  const headers: Record<string, string> = key ? { accept: "application/json", "x-cg-demo-api-key": key } : { accept: "application/json" };
  const memo = new Map<string, any>();
  let last = 0;
  let n = 0;
  async function get(path: string): Promise<any> {
    if (memo.has(path)) return memo.get(path);
    const name = (await sha1(path)) + ".json";
    const demo = await fetch(demoBase + name).catch(() => null);
    if (demo?.ok) {
      const j = await demo.json().catch(() => null);
      if (j?.path === path) { memo.set(path, j.body); return j.body; }
    }
    try {
      const saved = sessionStorage.getItem("cg:" + path);
      if (saved) { const body = JSON.parse(saved); memo.set(path, body); return body; }
    } catch { /* storage blocked: fine */ }
    for (let attempt = 0; attempt < 6; attempt++) {
      const wait = last + GAP_MS - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      last = Date.now();
      n++;
      const res = await fetch(base + path, { headers });
      if (key && (res.status === 400 || res.status === 401 || res.status === 403)) throw new AuthError(`CoinGecko refused this Demo API key (${res.status}). Clear the key field to use the public route.`);
      if (res.status === 429) { await new Promise((r) => setTimeout(r, 6000 * (attempt + 1))); continue; }
      if (res.status === 404) { memo.set(path, null); return null; }
      if (!res.ok) throw new Error(`CoinGecko ${res.status}`);
      const body = await res.json();
      memo.set(path, body);
      const before = Number(/before_timestamp=(\d+)/.exec(path)?.[1] ?? 0);
      if (!before || before < Date.now() / 1000 - 120) { try { sessionStorage.setItem("cg:" + path, JSON.stringify(body)); } catch { /* full: keep in memory */ } }
      return body;
    }
    throw new Error("CoinGecko's public route is busy (rate limit). Wait a minute and run again.");
  }
  return { get, source: key ? "demo" : "public", calls: () => n };
}

const clients = new Map<string, Client>();

export function check(calls: { mint: string; at: number; label?: string }[], rule: object, onProgress?: (done: number, total: number) => void, key = "") {
  if (!clients.has(key)) clients.set(key, browserClient(key));
  return runCheck(clients.get(key)!, calls, rule, { maxCalls: 40, onProgress });
}

export async function wallet(address: string) {
  // Solana's own public endpoint refuses browser pages (403, checked 03.12.2026); PublicNode's free endpoint answers them
  const { buys, scanned } = await walletBuys(address, { rpcUrl: "https://solana-rpc.publicnode.com", limit: 40, concurrency: 3, gapMs: 150 });
  return { scanned, buys: buys.map((b) => ({ mint: b.mint, at: b.at, quoteSpent: b.quoteSpent, quote: b.quote })) };
}

export async function demoCalls(): Promise<string> {
  const r = await fetch("demo/calls.txt");
  return r.ok ? r.text() : "";
}
