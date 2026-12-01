// Local server: serves the Caller check page and runs backtests. The CoinGecko key stays here, never in the browser.
//   node --env-file=.env src/server.ts   (PORT defaults to 8787)
import { createServer } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { backtest, DEFAULT_RULE, DEFAULT_COSTS, type Input, type Rule } from "./engine.ts";
import { makeClient, loadCall } from "./coingecko.ts";

const PORT = Number(process.env.PORT ?? 8787);
const WEB = join(import.meta.dirname, "..", "web");
const MAX_CALLS = 100;
const client = makeClient({ cacheDir: join(import.meta.dirname, "..", "cache") });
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
  const calls = (body.calls ?? []).slice(0, MAX_CALLS).map((c: any, i: number) => ({ id: String(i + 1), mint: String(c.mint), at: Math.floor(Number(c.at)), label: c.label ?? `Call ${i + 1}` }));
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
    if (req.method === "POST" && req.url === "/api/check") {
      const out = await check(JSON.parse(await readBody(req)));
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
}).listen(PORT, () => console.log(`Caller check on http://localhost:${PORT} (data: ${client.source === "pro" ? "CoinGecko pro API" : "public route, no key"})`));
