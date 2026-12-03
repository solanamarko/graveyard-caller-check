// Local server: serves the Caller check page and runs backtests. The CoinGecko key stays here, never in the browser.
//   node --env-file=.env src/server.ts   (PORT defaults to 8787)
import { createServer } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { makeClient } from "./coingecko.ts";
import { runCheck } from "./data.ts";
import { walletBuys, ADDRESS } from "./wallet.ts";

const PORT = Number(process.env.PORT ?? 8787);
const WEB = join(import.meta.dirname, "..", "web");
const DEMO_CALLS = join(import.meta.dirname, "..", "demo", "calls.txt");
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

function check(body: any) {
  return runCheck(client, Array.isArray(body.calls) ? body.calls : [], body.rule ?? {}, { maxCalls: 250 }); // local, own key: the whole recorded demo list fits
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
}).listen(PORT, "127.0.0.1", () => console.log(`Caller check on http://localhost:${PORT} (data: ${({ pro: "CoinGecko pro API", demo: "CoinGecko Demo API", public: "public route, no key" } as const)[client.source]})`));
