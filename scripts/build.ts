// Builds the static site into dist/: the page, the engine as plain JavaScript, and the recorded demo answers.
// No dependencies: Node's own TypeScript type stripping turns src/*.ts into browser modules.
//   node scripts/build.ts        then serve dist/ with any static host
import { stripTypeScriptTypes } from "node:module";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const out = join(root, "dist");
rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "js"), { recursive: true });

for (const name of ["engine", "data", "wallet", "browser"]) {
  const ts = readFileSync(join(root, "src", `${name}.ts`), "utf8");
  if (/from "node:/.test(ts)) throw new Error(`${name}.ts imports a Node module and cannot run in the browser`);
  const js = stripTypeScriptTypes(ts, { mode: "strip" }).replace(/from "(\.\/[\w-]+)\.ts"/g, 'from "$1.js"');
  writeFileSync(join(out, "js", `${name}.js`), js);
}

const html = readFileSync(join(root, "web", "index.html"), "utf8").replace('<html lang="en">', '<html lang="en" data-mode="static">');
if (!html.includes('data-mode="static"')) throw new Error("index.html: <html lang=\"en\"> not found");
writeFileSync(join(out, "index.html"), html);

mkdirSync(join(out, "demo"), { recursive: true });
cpSync(join(root, "demo", "calls.txt"), join(out, "demo", "calls.txt"));
cpSync(join(root, "demo", "cache"), join(out, "demo", "cache"), { recursive: true });
// The same recorded answers as one file keyed by request path, so the page loads the demo in one request, not ~240 in a row
const bundle: Record<string, unknown> = {};
for (const f of readdirSync(join(root, "demo", "cache"))) {
  const j = JSON.parse(readFileSync(join(root, "demo", "cache", f), "utf8"));
  if (typeof j?.path === "string") bundle[j.path] = j.body;
}
writeFileSync(join(out, "demo", "bundle.json"), JSON.stringify(bundle));
cpSync(join(root, "docs"), join(out, "docs"), { recursive: true });

// Security headers for Vercel (or any host that reads vercel.json): the page may only talk to CoinGecko and Solana RPC.
const csp = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src https://fonts.gstatic.com",
  "img-src 'self' data:",
  "connect-src 'self' https://api.geckoterminal.com https://api.coingecko.com https://solana-rpc.publicnode.com",
  "frame-ancestors 'none'",
  "base-uri 'none'",
].join("; ");
writeFileSync(join(out, "vercel.json"), JSON.stringify({ headers: [{ source: "/(.*)", headers: [
  { key: "Content-Security-Policy", value: csp },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "no-referrer" },
] }] }, null, 2));

console.log(`dist/ ready: ${readdirSync(join(out, "js")).length} modules, ${readdirSync(join(out, "demo", "cache")).length} recorded answers`);
