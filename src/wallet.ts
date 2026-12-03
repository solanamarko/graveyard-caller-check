// Read-only wallet import: a wallet's past token buys, from Solana RPC, as calls for the Caller check.
// Nothing is signed. The browser only shares the public address (Phantom/Solflare connect) or the user pastes it.

import { SOL_MINT } from "./data.ts";
export { SOL_MINT };
export const QUOTE_MINTS = new Set([
  SOL_MINT,
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // USDC
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // USDT
]);
export const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export type Buy = { mint: string; at: number; signature: string; quoteSpent: number; quote: "SOL" | "USD" };

/**
 * The buys in one jsonParsed transaction: a token the wallet received while it paid SOL, wrapped SOL or a stablecoin.
 * Transfers in (nothing paid) and sells (token out) are not buys.
 */
export function buysFromTx(tx: any, wallet: string): Buy[] {
  if (!tx || tx.meta?.err) return [];
  const keys: any[] = tx.transaction?.message?.accountKeys ?? [];
  const idx = keys.findIndex((k) => (typeof k === "string" ? k : k.pubkey) === wallet);
  const sig: string = tx.transaction?.signatures?.[0] ?? "";
  const delta = new Map<string, number>();
  const add = (list: any[], sign: number) => {
    for (const b of list ?? []) {
      if (b.owner !== wallet) continue;
      const amt = Number(b.uiTokenAmount?.uiAmountString ?? b.uiTokenAmount?.uiAmount ?? 0);
      delta.set(b.mint, (delta.get(b.mint) ?? 0) + sign * amt);
    }
  };
  add(tx.meta?.preTokenBalances, -1);
  add(tx.meta?.postTokenBalances, +1);
  // native SOL, with the network fee added back so a fee alone never looks like a purchase
  let sol = 0;
  if (idx >= 0) {
    sol = ((tx.meta.postBalances[idx] ?? 0) - (tx.meta.preBalances[idx] ?? 0)) / 1e9;
    if (idx === 0) sol += (tx.meta.fee ?? 0) / 1e9;
  }
  const solPaid = -(sol + (delta.get(SOL_MINT) ?? 0));
  const usdPaid = -((delta.get("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v") ?? 0) + (delta.get("Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB") ?? 0));
  const MIN_SOL = 0.003; // above rent for a new token account (about 0.002 SOL), so opening an account is not a buy
  const quote = usdPaid > 0.5 ? "USD" : solPaid > MIN_SOL ? "SOL" : null;
  if (!quote) return [];
  const out: Buy[] = [];
  for (const [mint, d] of delta) {
    if (QUOTE_MINTS.has(mint) || d <= 0) continue;
    out.push({ mint, at: tx.blockTime ?? 0, signature: sig, quoteSpent: quote === "USD" ? usdPaid : solPaid, quote });
  }
  return out;
}

/** The first buy of each token, oldest first. */
export function firstBuys(buys: Buy[]): Buy[] {
  const seen = new Map<string, Buy>();
  for (const b of [...buys].sort((a, b) => a.at - b.at)) if (!seen.has(b.mint)) seen.set(b.mint, b);
  return [...seen.values()];
}

async function rpc(url: string, method: string, params: unknown[]): Promise<any> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    if (res.status === 429) { await new Promise((r) => setTimeout(r, 2000 * (attempt + 1))); continue; }
    if (!res.ok) throw new Error(`Solana RPC ${res.status}`);
    const j = await res.json();
    if (j.error) throw new Error(`Solana RPC: ${j.error.message}`);
    return j.result;
  }
  throw new Error("Solana RPC kept rate limiting; set SOLANA_RPC_URL to your own endpoint");
}

/** A wallet's first buy per token among its last `limit` transactions. Read-only RPC calls. */
export async function walletBuys(address: string, opts: { rpcUrl?: string; limit?: number; gapMs?: number; concurrency?: number } = {}): Promise<{ buys: Buy[]; scanned: number }> {
  if (!ADDRESS.test(address)) throw new Error("not a Solana address");
  const env = typeof process !== "undefined" ? process.env?.SOLANA_RPC_URL : undefined; // the browser has no process
  const url = opts.rpcUrl ?? env ?? "https://api.mainnet-beta.solana.com";
  const limit = Math.min(opts.limit ?? 40, 300);
  const sigs: any[] = ((await rpc(url, "getSignaturesForAddress", [address, { limit }])) ?? []).filter((s: any) => !s.err);
  const buys: Buy[] = [];
  let scanned = 0;
  const workers = opts.concurrency ?? 4;
  let next = 0;
  await Promise.all(Array.from({ length: workers }, async () => {
    while (next < sigs.length) {
      const s = sigs[next++];
      const tx = await rpc(url, "getTransaction", [s.signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0 }]);
      scanned++;
      buys.push(...buysFromTx(tx, address));
      if (opts.gapMs ?? 100) await new Promise((r) => setTimeout(r, opts.gapMs ?? 100));
    }
  }));
  return { buys: firstBuys(buys), scanned };
}
