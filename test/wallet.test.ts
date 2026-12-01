import { test } from "node:test";
import assert from "node:assert/strict";
import { buysFromTx, firstBuys, SOL_MINT } from "../src/wallet.ts";

const W = "Wa11etAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const MEME = "MemeMintAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAApump";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const bal = (mint: string, owner: string, ui: number) => ({ mint, owner, uiTokenAmount: { uiAmountString: String(ui) } });

// Shaped like a jsonParsed getTransaction answer; the wallet is the fee payer (index 0).
function tx(o: { solPre?: number; solPost?: number; pre?: any[]; post?: any[]; fee?: number; err?: any; t?: number; sig?: string }) {
  return {
    blockTime: o.t ?? 1_790_000_000,
    transaction: { signatures: [o.sig ?? "SIG1"], message: { accountKeys: [{ pubkey: W, signer: true }, { pubkey: "Pool", signer: false }] } },
    meta: { err: o.err ?? null, fee: o.fee ?? 5000, preBalances: [o.solPre ?? 10e9, 0], postBalances: [o.solPost ?? 10e9, 0], preTokenBalances: o.pre ?? [], postTokenBalances: o.post ?? [] },
  };
}

test("a buy paid in native SOL is found, with the SOL paid", () => {
  const b = buysFromTx(tx({ solPre: 10e9, solPost: 9.5e9 - 5000, post: [bal(MEME, W, 1_000_000)] }), W);
  assert.equal(b.length, 1);
  assert.equal(b[0].mint, MEME);
  assert.equal(b[0].quote, "SOL");
  assert.ok(Math.abs(b[0].quoteSpent - 0.5) < 1e-9); // the network fee is not counted as the price
});

test("a buy paid in wrapped SOL is found", () => {
  const b = buysFromTx(tx({ pre: [bal(SOL_MINT, W, 2)], post: [bal(SOL_MINT, W, 1), bal(MEME, W, 500)], solPost: 10e9 - 5000 }), W);
  assert.equal(b.length, 1);
  assert.ok(Math.abs(b[0].quoteSpent - 1) < 1e-9);
});

test("a buy paid in USDC is found", () => {
  const b = buysFromTx(tx({ pre: [bal(USDC, W, 100)], post: [bal(USDC, W, 50), bal(MEME, W, 500)], solPost: 10e9 - 5000 }), W);
  assert.equal(b[0].quote, "USD");
  assert.equal(b[0].quoteSpent, 50);
});

test("a sell is not a buy", () => {
  assert.deepEqual(buysFromTx(tx({ pre: [bal(MEME, W, 500)], post: [bal(MEME, W, 0)], solPost: 11e9 }), W), []);
});

test("a token sent to the wallet for free (airdrop or spam) is not a buy", () => {
  // only the rent for the new token account was paid
  assert.deepEqual(buysFromTx(tx({ post: [bal(MEME, W, 1_000_000)], solPost: 10e9 - 2_039_280 - 5000 }), W), []);
});

test("a failed transaction is not a buy", () => {
  assert.deepEqual(buysFromTx(tx({ err: { InstructionError: [0, "Custom"] }, solPost: 9.5e9, post: [bal(MEME, W, 1)] }), W), []);
});

test("another owner's token balance in the same transaction is ignored", () => {
  assert.deepEqual(buysFromTx(tx({ solPost: 10e9 - 5000, post: [bal(MEME, "SomeoneElse", 1_000)] }), W), []);
});

test("only the first buy of each token is kept, oldest first", () => {
  const a = { mint: MEME, at: 200, signature: "b", quoteSpent: 1, quote: "SOL" as const };
  const b = { mint: MEME, at: 100, signature: "a", quoteSpent: 1, quote: "SOL" as const };
  const c = { mint: "Other", at: 150, signature: "c", quoteSpent: 1, quote: "SOL" as const };
  assert.deepEqual(firstBuys([a, b, c]).map((x) => x.signature), ["a", "c"]);
});
