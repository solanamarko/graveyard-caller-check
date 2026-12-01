// Caller check from the command line.
//   node src/report.ts calls.jsonl [--limit N] [--out report.json] [--tp 2] [--sl 0.5] [--hold 6h] [--size 100] [--delay 60]
// calls.jsonl: one call per line, {"mint": "...", "at": unix seconds, "label": "optional"}.
// Needs COINGECKO_API_KEY in the environment for real volume; without it the public route is used (slow, rate limited).
import { readFileSync, writeFileSync } from "node:fs";
import { backtest, DEFAULT_RULE, DEFAULT_COSTS, type Input, type Rule } from "./engine.ts";
import { makeClient, loadCall } from "./coingecko.ts";

const args = process.argv.slice(2);
const opt = (name: string, dflt?: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : dflt;
};
const file = args[0];
if (!file || file.startsWith("--")) {
  console.error("usage: node src/report.ts calls.jsonl [--limit N] [--out report.json] [--tp 2] [--sl 0.5] [--hold 6h] [--size 100] [--delay 60]");
  process.exit(2);
}
const hours = (s: string) => (s.endsWith("h") ? Number(s.slice(0, -1)) * 3600 : s.endsWith("m") ? Number(s.slice(0, -1)) * 60 : Number(s));
const rule: Rule = {
  ...DEFAULT_RULE,
  takeProfit: opt("tp") === "none" ? null : Number(opt("tp", String(DEFAULT_RULE.takeProfit))),
  stopLoss: opt("sl") === "none" ? null : Number(opt("sl", String(DEFAULT_RULE.stopLoss))),
  timeStopSec: hours(opt("hold", "6h")!),
  sizeUsd: Number(opt("size", "100")),
  entryDelaySec: Number(opt("delay", "60")),
};

const lines = readFileSync(file, "utf8").split("\n").filter((l) => l.trim());
const limit = Number(opt("limit", String(lines.length)));
const calls = lines.slice(0, limit).map((l, i) => {
  const j = JSON.parse(l);
  return { id: String(i + 1), mint: j.mint, at: Math.floor(Number(j.at)), label: j.label ?? `Call ${i + 1}` };
});

const client = makeClient({ demoDir: "demo/cache" });
console.error(`source: ${client.source === "pro" ? "CoinGecko pro API (key)" : "public GeckoTerminal route (no key: slow)"}, ${calls.length} calls`);
const inputs: Input[] = [];
for (const c of calls) {
  try {
    const { pool, candles } = await loadCall(client, c.mint, c.at, rule.entryDelaySec + rule.maxEntryWaitSec + rule.timeStopSec);
    inputs.push({ call: c, pool, candles });
  } catch (e) {
    console.error(`call ${c.id}: ${(e as Error).message}`);
    inputs.push({ call: c, pool: null, candles: [] });
  }
}
const r = backtest(inputs, rule, DEFAULT_COSTS);
const s = r.summary;
const pct = (x: number | null) => (x === null ? "n/a" : `${(x * 100).toFixed(1)}%`);
console.log(`calls ${s.calls} · entered ${s.entered} · not entered ${s.notEntered} · no data ${s.noData}`);
console.log(`take profit ${s.takeProfit} · stop ${s.stops} · time stop ${s.timeStops} · could not exit ${s.noExit} · dead today ${s.deadNow}`);
console.log(`NET, every coin counted: ${pct(s.netReturn)} ($${s.pnlUsd.toFixed(2)} on $${s.invested})`);
console.log(`survivors only (${s.survivorsEntered}): ${pct(s.survivorsNetReturn)} · gap ${s.survivorshipGapPts === null ? "n/a" : s.survivorshipGapPts.toFixed(1) + " pts"}`);
console.log(`costs: fees $${s.feesUsd.toFixed(2)} · slippage $${s.slippageUsd.toFixed(2)} · network $${s.txUsd.toFixed(2)}`);
console.log(`band: pools half as deep ${pct(r.band.shallowPools)} · twice as deep ${pct(r.band.deepPools)} · unsellable valued at last price ${pct(r.band.sellableAtLastPrice)} · take profit on spikes ${pct(r.band.takeProfitOnSpikes)}`);
console.error(`CoinGecko calls made: ${client.calls()} (the rest from cache)`);
const out = opt("out");
if (out) writeFileSync(out, JSON.stringify({ generatedAt: new Date().toISOString(), source: client.source, ...r }, null, 1));
