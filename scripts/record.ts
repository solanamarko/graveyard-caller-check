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
// frames follow the wall clock: a slow screenshot is repeated for the time it took, so the video plays in real time
let frame = 0;
const captions: { from: number; to: number; text: string }[] = [];
let recording = true;
let t0 = 0;
const shooter = (async () => {
  while (recording) {
    if (!t0) { await sleep(50); continue; } // a screenshot sent during navigation can hang; start once the page is ready
    const started = Date.now();
    const shot = await cdp("Page.captureScreenshot", { format: "jpeg", quality: 85 }, 2000);
    if (shot?.data && t0) {
      const buf = Buffer.from(shot.data, "base64");
      const upTo = Math.max(frame + 1, Math.floor(((Date.now() - t0) / 1000) * FPS));
      while (frame < upTo) writeFileSync(join(tmp, `f${String(frame++).padStart(5, "0")}.jpg`), buf);
    }
    await sleep(Math.max(0, 1000 / FPS - (Date.now() - started)));
  }
})();
const clock = () => (t0 ? (Date.now() - t0) / 1000 : 0);
// captions are drawn in the page (this ffmpeg has no subtitle filter) and also saved as an .srt next to the video
const capBox = `(()=>{let c=document.getElementById('__cap');if(!c){c=document.createElement('div');c.id='__cap';c.style.cssText='position:fixed;z-index:99998;left:50%;bottom:36px;transform:translateX(-50%);max-width:1100px;padding:12px 22px;border-radius:10px;background:rgba(0,0,0,.78);color:#fff;font:600 24px/1.35 Inter,system-ui,sans-serif;text-align:center;pointer-events:none;transition:opacity .25s';document.body.appendChild(c)}return c})()`;
const say = async (text: string) => {
  const now = clock();
  if (captions.length) captions[captions.length - 1].to = now;
  captions.push({ from: now, to: now + 999, text });
  await js(`(${capBox}).textContent=${JSON.stringify(text)}`);
};
// a visible cursor, so the viewer sees where the clicks go
const cursor = `(()=>{let c=document.getElementById('__c');if(!c){c=document.createElement('div');c.id='__c';c.style.cssText='position:fixed;z-index:99999;width:18px;height:18px;border-radius:50%;background:rgba(245,196,81,.85);box-shadow:0 0 0 4px rgba(245,196,81,.25);pointer-events:none;transition:all .45s ease;left:700px;top:450px';document.body.appendChild(c)}return c})()`;
async function moveTo(sel: string) {
  const r = await js(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)return null;e.scrollIntoView({block:'center',behavior:'smooth'});const b=e.getBoundingClientRect();return [b.left+b.width/2,b.top+b.height/2]})()`);
  if (!r) throw new Error(`not found: ${sel}`);
  // smooth scrolling keeps moving for a while: wait until the element holds still, or the click lands on another row
  const at = () => js(`(()=>{const b=document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect();return [b.left+b.width/2,b.top+b.height/2]})()`);
  let r2 = await at();
  for (let i = 0; i < 30; i++) { await sleep(120); const n = await at(); if (Math.abs(n[1] - r2[1]) < 0.5 && Math.abs(n[0] - r2[0]) < 0.5) break; r2 = n; }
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
// the chart opens in the row after the clicked one: bring both above the caption
const showChart = async (i: string) => { await js(`(()=>{const r=document.querySelector('tr.t[data-i="${i}"]');const n=r?.nextElementSibling;const top=r.getBoundingClientRect().top+scrollY;window.scrollTo({top:top-160,behavior:'smooth'});})()`); await sleep(700);
  if (!(await js(`!document.getElementById('c${i}').hidden`))) throw new Error(`chart for row ${i} did not open: the click hit another row`);
};
// a clean still for the README: caption and cursor hidden for one screenshot
const stillShot = async (file: string) => {
  await js(`document.getElementById('__cap').style.opacity=0;document.getElementById('__c').style.opacity=0`); await sleep(350);
  const shot = await cdp("Page.captureScreenshot", { format: "png" });
  if (shot?.data) writeFileSync(join(import.meta.dirname, "..", file), Buffer.from(shot.data, "base64"));
  await js(`document.getElementById('__cap').style.opacity=1;document.getElementById('__c').style.opacity=1`);
};
const waitFor = async (expr: string, ms = 120000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await js(expr)) return; await sleep(250); } throw new Error(`timeout: ${expr}`); };

try {
  await cdp("Page.navigate", { url: base + "/" });
  await waitFor("document.readyState==='complete' && !!document.getElementById('field')");
  await js(cursor);
  await js(capBox);
  t0 = Date.now(); // the video starts once the page is ready; the page replays the demo list on its own
  await say("Caller channels post their wins. Graveyard replays every call: one candle per call");
  await waitFor("/Counting the dead/.test(document.getElementById('lab').textContent)", 60000);
  await say("Survivors only looks good. Now the dead coins are counted back in");
  await waitFor("document.getElementById('side').classList.contains('on')", 60000);
  await sleep(1200);
  await say("165 of 172 coins are dead today. Every coin counted: −31.7%");
  await moveTo("#big"); await sleep(3000);
  await say("The gap is what survivor-only backtests hide");
  await moveTo("#side"); await sleep(3500);
  await say("Every cost in dollars, and a range instead of one number");
  await moveTo("#band"); await sleep(5000);
  await say("Each row links to its pool on CoinGecko. Tap one to see the price after the call");
  // pick rows by what this run actually holds (visible rows only), so a caption never describes a row that is not there
  const pickRow = (status: string, worst: boolean) => js(`(()=>{const rows=[...document.querySelectorAll('tr.t')].filter(r=>r.offsetParent).map(r=>({i:r.dataset.i,t:r.innerText,n:parseFloat((r.innerText.replace('\u2212','-').match(/([+-]\\d+\\.\\d)%/)||[])[1])})).filter(r=>r.t.includes(${JSON.stringify(status)}));if(!rows.length)return null;if(${worst})rows.sort((a,b)=>a.n-b.n);return rows[0]})()`);
  const noExit = await pickRow("could not exit", false);
  if (noExit) {
    await click(`tr.t[data-i="${noExit.i}"]`); await showChart(noExit.i); await sleep(4500);
    await say("Nobody traded it again: you could not sell, so it counts as zero");
    await sleep(4000);
  } else {
    const rug = await pickRow("stop", true);
    if (rug) {
      await click(`tr.t[data-i="${rug.i}"]`); await showChart(rug.i); await sleep(4000);
      await say(`A rug: the price fell through the stop inside one candle, so the sale fills at the close. \u2212${Math.abs(rug.n).toFixed(1)}% on this call`);
      await sleep(5000);
    }
  }
  const tp = await pickRow("take profit", false);
  if (tp) { await click(`tr.t[data-i="${tp.i}"]`); await showChart(tp.i); await stillShot("docs/screenshot-chart.png"); await say("The winners still count, after fees and slippage"); await sleep(4500); }
  await say("Change the rule and test again: take profit 3x, stop at 30%");
  await typeInto("#tp", "3", 80); await typeInto("#sl", "30", 80);
  await click("#run");
  await waitFor("!document.getElementById('run').disabled && document.getElementById('side').classList.contains('on')", 120000);
  await sleep(1500);
  await say("Or check yourself: paste a wallet, read-only, and your own buys become the list");
  await moveTo("#wallet"); await sleep(4500);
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
