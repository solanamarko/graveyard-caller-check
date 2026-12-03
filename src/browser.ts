// Browser client for the static site: no server and no key. Calls CoinGecko's public onchain route (GeckoTerminal)
// from the visitor's own browser, so each visitor uses their own rate limit. Recorded demo answers load first.
import type { Client } from "./data.ts";
import { runCheck } from "./data.ts";
import { walletBuys } from "./wallet.ts";

const PUBLIC = "https://api.geckoterminal.com/api/v2";
const GAP_MS = 2100; // the public route allows about 30 calls a minute per visitor

async function sha1(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function browserClient(demoBase = "demo/cache/"): Client {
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
      const res = await fetch(PUBLIC + path, { headers: { accept: "application/json" } });
      if (res.status === 429) { await new Promise((r) => setTimeout(r, 6000 * (attempt + 1))); continue; }
      if (res.status === 404) { memo.set(path, null); return null; }
      if (!res.ok) throw new Error(`CoinGecko ${res.status}`);
      const body = await res.json();
      memo.set(path, body);
      try { sessionStorage.setItem("cg:" + path, JSON.stringify(body)); } catch { /* full: keep in memory */ }
      return body;
    }
    throw new Error("CoinGecko's public route is busy (rate limit). Wait a minute and run again.");
  }
  return { get, source: "public", calls: () => n };
}

const client = browserClient();

export function check(calls: { mint: string; at: number; label?: string }[], rule: object, onProgress?: (done: number, total: number) => void) {
  return runCheck(client, calls, rule, { maxCalls: 40, onProgress });
}

export async function wallet(address: string) {
  const { buys, scanned } = await walletBuys(address, { limit: 40, concurrency: 3, gapMs: 150 });
  return { scanned, buys: buys.map((b) => ({ mint: b.mint, at: b.at, quoteSpent: b.quoteSpent, quote: b.quote })) };
}

export async function demoCalls(): Promise<string> {
  const r = await fetch("demo/calls.txt");
  return r.ok ? r.text() : "";
}
