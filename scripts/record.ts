// Records the demo video: drives a headless Chrome over the DevTools protocol (Node's own WebSocket, no dependencies),
// clicks and types through the app like a person, saves frames, and ffmpeg turns them into an mp4 with captions.
//   node scripts/record.ts http://localhost:8795 out.mp4
import { spawn } from "node:child_process";
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [base = "http://localhost:8795", out = "docs/demo.mp4"] = process.argv.slice(2);
const W = 1440, H = 900, FPS = 12;
const tmp = join(import.meta.dirname, "..", "scratch", "frames");
rmSync(tmp, { recursive: true, force: true });
mkdirSync(tmp, { recursive: true });

const chrome = spawn("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", [
  "--headless=new", "--remote-debugging-port=9333", `--window-size=${W},${H}`, "--hide-scrollbars", "--force-dark-mode",
  `--user-data-dir=${join(tmp, "profile")}`, "about:blank",
], { stdio: "ignore" });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let wsUrl = "";
for (let i = 0; i < 50 && !wsUrl; i++) {
  await sleep(200);
  try { wsUrl = (await (await fetch("http://127.0.0.1:9333/json/list")).json()).find((t: any) => t.type === "page")?.webSocketDebuggerUrl ?? ""; } catch {}
}
if (!wsUrl) throw new Error("Chrome did not start");
const ws = new WebSocket(wsUrl);
await new Promise((r) => ws.addEventListener("open", r, { once: true }));
let id = 0;
const pending = new Map<number, (v: any) => void>();
ws.addEventListener("message", (e) => { const m = JSON.parse(String(e.data)); if (m.id && pending.has(m.id)) { pending.get(m.id)!(m.result ?? m.error); pending.delete(m.id); } });
// every call gets a timeout: a screenshot taken mid-navigation can stay unanswered, and one lost reply must not stall the run
const cdp = (method: string, params: object = {}, ms = 8000) => new Promise<any>((r) => {
  const i = ++id;
  const t = setTimeout(() => { pending.delete(i); r(null); }, ms);
  pending.set(i, (v) => { clearTimeout(t); r(v); });
  ws.send(JSON.stringify({ id: i, method, params }));
});
const js = async (expr: string) => (await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }))?.result?.value;

await cdp("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: 1, mobile: false });
await cdp("Page.enable");

// frames: a steady clock; each frame is a screenshot, the caption is drawn later by ffmpeg
let frame = 0;
const captions: { from: number; to: number; text: string }[] = [];
let recording = true;
const shooter = (async () => {
  while (recording) {
    const t0 = Date.now();
    const shot = await cdp("Page.captureScreenshot", { format: "jpeg", quality: 85 });
    if (shot?.data) writeFileSync(join(tmp, `f${String(frame++).padStart(5, "0")}.jpg`), Buffer.from(shot.data, "base64"));
    await sleep(Math.max(0, 1000 / FPS - (Date.now() - t0)));
  }
})();
// captions are drawn in the page (this ffmpeg has no subtitle filter) and also saved as an .srt next to the video
const capBox = `(()=>{let c=document.getElementById('__cap');if(!c){c=document.createElement('div');c.id='__cap';c.style.cssText='position:fixed;z-index:99998;left:50%;bottom:36px;transform:translateX(-50%);max-width:1100px;padding:12px 22px;border-radius:10px;background:rgba(0,0,0,.78);color:#fff;font:600 24px/1.35 Inter,system-ui,sans-serif;text-align:center;pointer-events:none;transition:opacity .25s';document.body.appendChild(c)}return c})()`;
const say = async (text: string) => {
  const now = frame / FPS;
  if (captions.length) captions[captions.length - 1].to = now;
  captions.push({ from: now, to: now + 999, text });
  await js(`(${capBox}).textContent=${JSON.stringify(text)}`);
};

// a visible cursor, so the viewer sees where the clicks go
const cursor = `(()=>{let c=document.getElementById('__c');if(!c){c=document.createElement('div');c.id='__c';c.style.cssText='position:fixed;z-index:99999;width:18px;height:18px;border-radius:50%;background:rgba(245,196,81,.85);box-shadow:0 0 0 4px rgba(245,196,81,.25);pointer-events:none;transition:all .45s ease;left:700px;top:450px';document.body.appendChild(c)}return c})()`;
async function moveTo(sel: string) {
  const r = await js(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)return null;e.scrollIntoView({block:'center',behavior:'smooth'});const b=e.getBoundingClientRect();return [b.left+b.width/2,b.top+b.height/2]})()`);
  await sleep(500);
  const r2 = await js(`(()=>{const b=document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect();return [b.left+b.width/2,b.top+b.height/2]})()`);
  if (!r || !r2) throw new Error(`not found: ${sel}`);
  await js(`(${cursor}).style.left='${r2[0] - 9}px',(${cursor}).style.top='${r2[1] - 9}px'`);
  await sleep(600);
  return r2;
}
async function click(sel: string) {
  const [x, y] = await moveTo(sel);
  for (const type of ["mousePressed", "mouseReleased"]) await cdp("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
  await sleep(300);
}
async function typeInto(sel: string, text: string, perChar = 4) {
  await click(sel);
  await js(`document.querySelector(${JSON.stringify(sel)}).value=''`);
  for (const ch of text) { await cdp("Input.insertText", { text: ch }); if (perChar) await sleep(perChar); }
}
const waitFor = async (expr: string, ms = 120000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await js(expr)) return; await sleep(250); } throw new Error(`timeout: ${expr}`); };

try {
  await cdp("Page.navigate", { url: base + "/" });
  await waitFor("document.readyState==='complete' && !!document.getElementById('run')");
  await js(cursor);
  await js(capBox);
  await say("Caller channels post their wins. The coins that died quietly disappear.");
  await sleep(4000);
  await say("Paste a caller's list: token address and time of each call");
  await click("#sample");
  await sleep(2500);
  await say("Graveyard replays every call on CoinGecko's minute candles, dead pools included");
  await click("#run");
  await waitFor("document.getElementById('results').style.display==='block' && !document.getElementById('run').disabled");
  await sleep(800);
  await say("Survivors only vs every coin counted, after fees and slippage");
  await moveTo("#surv"); await sleep(3500);
  await moveTo("#net"); await sleep(3500);
  await say("The gap is what survivor-only backtests hide");
  await moveTo("#gap"); await sleep(4000);
  await say("Every cost in dollars, and a range instead of one number");
  await moveTo("#band"); await sleep(6000);
  await say("Each row links to its pool on CoinGecko. Tap one to see the price after the call");
  // pick rows by what this run actually holds, so a caption never describes a row that is not there
  const pickRow = (status: string, worst: boolean) => js(`(()=>{const rows=[...document.querySelectorAll('tr.t')].map(r=>({i:r.dataset.i,t:r.innerText,n:parseFloat((r.innerText.match(/([+-]\\d+\\.\\d)%/)||[])[1])})).filter(r=>r.t.includes(${JSON.stringify(status)}));if(!rows.length)return null;if(${worst})rows.sort((a,b)=>a.n-b.n);return rows[0]})()`);
  const noExit = await pickRow("could not exit", false);
  if (noExit) {
    await click(`tr.t[data-i="${noExit.i}"]`); await sleep(5000);
    await say("Nobody traded it again: you could not sell, so it counts as zero");
    await sleep(4000);
  } else {
    const rug = await pickRow("stop", true);
    if (rug) {
      await click(`tr.t[data-i="${rug.i}"]`); await sleep(4500);
      await say(`A rug: the price fell through the stop inside one candle, so the sale fills at the close. ${rug.n}% on this call`);
      await sleep(5000);
    }
  }
  const tp = await pickRow("take profit", false);
  if (tp) { await click(`tr.t[data-i="${tp.i}"]`); await say("The winners still count, after fees and slippage"); await sleep(4500); }
  await say("Change the rule and test again: take profit 3x, stop at 30%");
  await typeInto("#tp", "3", 80); await typeInto("#sl", "30", 80);
  await click("#run");
  await waitFor("!document.getElementById('run').disabled");
  await moveTo("#net"); await sleep(4500);
  await say("Or check yourself: connect a wallet, read-only, and your own buys become the list");
  await moveTo("#connect"); await sleep(4500);
  await say("Data by CoinGecko API · runs in your browser · open source");
  await moveTo("footer"); await sleep(4000);
} finally {
  recording = false;
  await shooter;
  if (captions.length) captions[captions.length - 1].to = frame / FPS;
  ws.close();
  chrome.kill();
}

// captions as an SRT burned in by ffmpeg
const ts = (s: number) => { const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = Math.floor(s % 60), ms = Math.round((s % 1) * 1000); return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")},${String(ms).padStart(3, "0")}`; };
const srt = join(tmp, "captions.srt");
writeFileSync(srt, captions.map((c, i) => `${i + 1}\n${ts(c.from)} --> ${ts(c.to)}\n${c.text}\n`).join("\n"));
const ff = spawn("ffmpeg", ["-y", "-loglevel", "error", "-framerate", String(FPS), "-i", join(tmp, "f%05d.jpg"),
  "-c:v", "libx264", "-pix_fmt", "yuv420p", "-r", "30", out], { stdio: "inherit" });
await new Promise((r) => ff.on("close", r));
copyFileSync(srt, out.replace(/\.mp4$/, "") + ".srt");
console.log(`${out}: ${frame} frames, ${(frame / FPS).toFixed(0)} s, ${captions.length} captions`);
