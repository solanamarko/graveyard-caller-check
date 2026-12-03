// Picks the recorded demo list by a rule fixed BEFORE seeing any result, so the demo is not cherry-picked:
// from the full call list, the first call of each token, only calls whose hold window has ended, the most recent N.
// Then records CoinGecko's answers for exactly those calls into demo/cache, so the demo runs offline.
//   node --env-file=.env scripts/pick-demo.ts scratch/desk-calls.jsonl [N=40]
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeClient } from "../src/coingecko.ts";
import { runCheck, type Client } from "../src/data.ts";
import { DEFAULT_RULE } from "../src/engine.ts";

const root = join(import.meta.dirname, "..");
const [file, nArg] = process.argv.slice(2);
if (!file) { console.error("usage: node --env-file=.env scripts/pick-demo.ts calls.jsonl [N]"); process.exit(2); }
const N = Number(nArg ?? 40);
const window = DEFAULT_RULE.entryDelaySec + DEFAULT_RULE.maxEntryWaitSec + DEFAULT_RULE.timeStopSec;
const now = Date.now() / 1000;

const all = readFileSync(file, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l)).map((j) => ({ mint: String(j.mint), at: Math.floor(Number(j.at)) }));
all.sort((a, b) => a.at - b.at);
const seen = new Set<string>();
const firsts = all.filter((c) => (seen.has(c.mint) ? false : (seen.add(c.mint), true)));
const ended = firsts.filter((c) => c.at + window + 3600 < now);
const pick = ended.slice(-N);
console.error(`${all.length} calls · ${firsts.length} distinct tokens · ${ended.length} with the hold window over · picked the last ${pick.length}`);

// record every path the run asks for
const inner = makeClient({ cacheDir: join(root, "cache") });
const paths = new Set<string>();
const recording: Client = { get: (p) => { paths.add(p); return inner.get(p); }, get source() { return inner.source; }, calls: () => inner.calls() } as Client;
const r = await runCheck(recording, pick, {}, { maxCalls: Infinity, onProgress: (d, n) => process.stderr.write(`\r${d}/${n}`) });
process.stderr.write("\n");

const demoCache = join(root, "demo", "cache");
rmSync(demoCache, { recursive: true, force: true });
mkdirSync(demoCache, { recursive: true });
let copied = 0, missing = 0;
for (const p of paths) {
  const name = createHash("sha1").update(p).digest("hex") + ".json";
  const src = join(root, "cache", name);
  if (existsSync(src)) { copyFileSync(src, join(demoCache, name)); copied++; } else missing++; // 404s are not cached
}
writeFileSync(join(root, "demo", "calls.txt"), pick.map((c) => `${c.mint} ${c.at}`).join("\n") + "\n");
const s = r.summary;
console.log(`demo: ${pick.length} calls, ${copied} answers recorded (${missing} not cached: 404 or unfinished), ${readdirSync(demoCache).length} files`);
console.log(`counted ${s.entered} · no data ${s.noData} · fetch failed ${s.fetchFailed} · alive today ${s.survivorsEntered} · net ${(s.netReturn * 100).toFixed(1)}% · survivors only ${s.survivorsNetReturn === null ? "n/a" : (s.survivorsNetReturn * 100).toFixed(1) + "%"}`);
console.error(`CoinGecko calls made: ${inner.calls()}`);
