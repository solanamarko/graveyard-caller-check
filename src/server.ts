// Local server: serves the Caller check page and runs backtests. The CoinGecko key stays here, never in the browser.
//   node --env-file=.env src/server.ts   (PORT defaults to 8787)
import { createServer } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { backtest, DEFAULT_RULE, DEFAULT_COSTS, type Input, type Rule } from "./engine.ts";
import { makeClient, loadCall } from "./coingecko.ts";
import { walletBuys, ADDRESS } from "./wallet.ts";

const PORT = Number(process.env.PORT ?? 8787);
const WEB = join(import.meta.dirname, "..", "web");
const DEMO_CALLS = join(import.meta.dirname, "..", "demo", "calls.txt");
const MAX_CALLS = 100;
const MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/; // base58 Solana address
const LOCAL_HOSTS = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`]);
const client = makeClient({ cacheDir: join(import.meta.dirname, "..", "cache"), demoDir: join(import.meta.dirname, "..", "demo", "cache") });
const types: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml" };

function readBody(req: any): Promise<string> {
  return new Promise((ok, bad) => {
    let b = "";
    req.on("data", (c: Buffer) => { b += c; if (b.length > 1e6) { bad(new Error("too large")); req.destroy(); } });
    req.on("end", () => ok(b));
  });
}

async function check(body: any) {
  const rule: Rule = { ...DEFAULT_RULE, ...(body.rule ?? {}) };
  const raw = Array.isArray(body.calls) ? body.calls.slice(0, MAX_CALLS) : [];
  const calls = raw.map((c: any, i: number) => {
    const mint = String(c?.mint ?? "");
    const at = Math.floor(Number(c?.at));
    if (!MINT.test(mint)) throw new Error(`call ${i + 1}: not a Solana token address`);
    if (!Number.isFinite(at) || at < 1.5e9 || at > Date.now() / 1000) throw new Error(`call ${i + 1}: bad call time`);
    return { id: String(i + 1), mint, at, label: `Call ${i + 1}` };
  });
  const inputs: Input[] = [];
  for (const c of calls) {
    try {
      const { pool, candles } = await loadCall(client, c.mint, c.at, rule.entryDelaySec + rule.maxEntryWaitSec + rule.timeStopSec);
      inputs.push({ call: c, pool, candles });
    } catch {
      inputs.push({ call: c, pool: null, candles: [] });
    }
  }
  const r = backtest(inputs, rule, DEFAULT_COSTS);
  // a light price series per call for the chart: closes from the call to the end of the hold window
  const series = inputs.map((x) => x.candles.filter((k) => k.t >= x.call.at - 600 && k.t <= x.call.at + rule.timeStopSec + rule.maxEntryWaitSec).map((k) => [k.t, k.c]));
  return { source: client.source, ...r, series };
}

createServer(async (req, res) => {
  try {
    if (!LOCAL_HOSTS.has(String(req.headers.host))) { res.writeHead(403); return res.end("local use only"); } // DNS rebinding
    if (req.method === "GET" && req.url === "/api/demo") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      return res.end(existsSync(DEMO_CALLS) ? readFileSync(DEMO_CALLS, "utf8") : "");
    }
    if (req.method === "POST" && (req.url === "/api/check" || req.url === "/api/wallet")) {
      const origin = req.headers.origin;
      if (origin && !LOCAL_HOSTS.has(origin.replace(/^https?:\/\//, ""))) { res.writeHead(403); return res.end("cross-origin request refused"); }
      if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) { res.writeHead(415); return res.end("json only"); }
      const body = JSON.parse(await readBody(req));
      let out: unknown;
      if (req.url === "/api/wallet") {
        const address = String(body.address ?? "");
        if (!ADDRESS.test(address)) throw new Error("not a Solana address");
        const { buys, scanned } = await walletBuys(address, { limit: Math.min(Number(body.limit) || 40, 300) });
        out = { scanned, buys: buys.map((b) => ({ mint: b.mint, at: b.at, quoteSpent: b.quoteSpent, quote: b.quote })) };
      } else out = await check(body);
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify(out));
    }
    const path = normalize(decodeURIComponent((req.url ?? "/").split("?")[0])).replace(/^(\.\.[/\\])+/, "");
    const file = join(WEB, path === "/" ? "index.html" : path);
    if (!file.startsWith(WEB) || !existsSync(file)) { res.writeHead(404); return res.end("not found"); }
    res.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream" });
    res.end(readFileSync(file));
  } catch (e) {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: (e as Error).message }));
  }
}).listen(PORT, "127.0.0.1", () => console.log(`Caller check on http://localhost:${PORT} (data: ${client.source === "pro" ? "CoinGecko pro API" : "public route, no key"})`));
