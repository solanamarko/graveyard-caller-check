# Graveyard: Caller check

**Before you follow a caller, see what following them really returned, with the dead coins counted.**

Memecoin caller channels post their wins. The coins that died quietly disappear from screeners, so every backtest you see is a survivors-only backtest. CoinGecko keeps the dead pools. Graveyard replays each call on its pool's real minute candles, charges fees and slippage on every trade, counts a coin you could not sell as a total loss, and prints two numbers side by side: what a survivors-only backtest says, and what you would really have made.

Built for **Long Tail**, the CoinGecko API x Superteam hackathon on Solana, Trading & Financial Markets track. Every line in this repo was written from 1 December 2026.

![Caller check results](docs/screenshot-results.png)

## Try it

- **Live site** (no install, no key): https://graveyard-caller-check.vercel.app. The engine runs in your browser and calls CoinGecko's onchain API from it, so you use your own rate limit. Paste your own CoinGecko Demo API key in the page for more calls per minute; it stays in your browser.
- **Locally**, for long lists with an Analyst or Demo key kept on your machine: the 3 commands below.

## Quick start (3 commands)

Needs Node 23.6 or newer (TypeScript runs directly, no build step, no dependencies).

```bash
git clone https://github.com/solanamarko/graveyard-caller-check.git && cd graveyard-caller-check
cp .env.example .env        # add COINGECKO_API_KEY and COINGECKO_PLAN (optional: the demo works without them)
node --env-file=.env src/server.ts
```

Open http://localhost:8787/?demo to run the recorded demo list, or paste your own calls.

**What the demo shows.** 198 real memecoin calls from one caller's anonymised list, 18 September to 1 November 2026, one call per token: the first time each token was called, only calls whose hold window has ended (`scripts/pick-demo.ts`). That is every token in the list, nothing picked out. With the default rule (buy 60 s after the call, $100, take profit 2x, stop 50%, sell after 6 h):

| | |
|---|---|
| Survivors only (the 7 tokens still alive) | **+14.9%** |
| Every coin counted, after costs | **−31.7%** |
| The gap a survivors-only backtest hides | **47 points** |
| Dead today | 165 of the 172 counted |
| Not counted | 9 with no CoinGecko data, 17 never traded after the call (both shown, never silently dropped) |

Small samples swing: the most recent 40 tokens alone hold one survivor that did worse than the rest. That is why the page prints the counts next to every number. CoinGecko's answers for exactly these calls are recorded in `demo/cache` (3 Dec 2026), so the demo runs offline and gives the same numbers for everyone.

Run the tests, or build the static site into `dist/` (any static host serves it):

```bash
node --test test/
node scripts/build.ts
```

Command line, for a file of calls (one JSON object per line: `{"mint": "...", "at": <unix seconds>}`):

```bash
node --env-file=.env src/report.ts calls.jsonl --tp 2 --sl 0.5 --hold 6h --size 100 --out report.json
```

## What you get

- **Net return, every coin counted**, after DEX fees, network fees and slippage, with how many calls were counted and how many had no CoinGecko data (never silently dropped).
- **Survivors only**: the same rule on the coins that still trade today. The difference is the **survivorship gap**.
- **A range, not a single number**: the result if pools were half as deep or twice as deep, if dead coins could still be sold at their last price, if one-candle spikes to the take profit could be sold, if stops always filled at the level, and if the coins without data were total losses.
- **Every trade auditable**: each row links to its pool on GeckoTerminal (CoinGecko); tap it to see the price after the call on a log chart, with the buy and the sell marked. A token called twice is marked.
- **Your own buys**: connect Phantom or Solflare, or paste a wallet address, and your past buys become the list of calls.

![A call that hit 2x and then died](docs/screenshot-chart.png)

## How the numbers are made (and why you can trust them)

Fills are conservative on purpose. The track asks "are the numbers right, and is the risk handled?", so every assumption that can move a result is a parameter and is shown on screen.

| Step | Rule |
|---|---|
| Pool | The pool a buyer would have used at call time: pools created after the call are out; a graduated pool (PumpSwap, Raydium, Meteora) beats the pump.fun curve. A call on the curve whose token graduated during the hold continues on the new pool, so a migration is not mistaken for a dead coin |
| Entry | Open of the first minute candle that starts at or after call time + delay. Never a price from before the signal |
| Exit | Take profit, stop, or time stop (sold at the close of the last candle before the exit time). If one candle touches both the stop and the take profit, the stop is assumed first. A candle that opens beyond a level fills at its open. A stop inside a crash candle that closes below the stop fills at that close, not at the level |
| Take profit | Counts only when the minute candle closes at or above the level. A one-candle spike (often a sandwich bot) is not a fill a real seller could get. The band shows the result if spikes could be sold |
| Dead coin | If nobody traded in the hour before the exit time, the position counts as unsellable: zero |
| Still open | A call whose hold window has not ended yet is shown and left out |
| Fees | Per DEX and per side (PumpSwap 0.3%, Raydium 0.25%, pump.fun curve 1%, others 0.3%), plus $0.10 network cost per side |
| Slippage | Constant-product price impact on the pool depth at that moment. For PumpSwap and Raydium pools the depth is worked back from the reserve CoinGecko reports: reserve(t) = reserve_now x sqrt(price(t) / price_now) x sqrt(SOL(t) / SOL_now). The SOL factor matters: the reserve is priced in today's SOL (about $67 on 3 Dec 2026, against $110 to $120 in September), so without it past pools look too shallow. SOL(t) is that day's open (no look-ahead); SOL_now comes from the same pool answer. Other pools use a capped share of the previous hour's volume, marked as the rougher estimate |
| Alive today | At least one pool of the token has a reserve of $10k or more and $1k or more traded in the last 24 hours |
| No data | A call with no pool listed at call time, no candles, or no answer from CoinGecko is shown as not counted, and the range shows the result if it were a total loss. A refused API key stops the run with a message |

**Tests** (`node --test test/`, 29 tests, no network: real CoinGecko fixtures and a fake CoinGecko for the data layer):
- A real call (CHARM, 18 Sep 2026) replayed on CoinGecko's recorded minute candles matches an independent hand calculation to the cent. Entry at $0.000315. Price spiked to 2x after 70 minutes but closed below it, so it is not a fill. 126 minutes after entry one candle opens at $0.000351 and closes at $0.000134, below the stop: the stop fills at that close, −$58.43 on $100. Filling at the stop level would show −$51.01; counting the spike as a sale would show +$95.35. (The app shows a slightly different figure for this call because it also applies the SOL factor; the test pins the formula without it.)
- Controls that must fail if the engine cheats: a coin with no trade after entry counts as a total loss; a survivors-only list shows a zero gap and adding a dead coin opens one; a candle that started before the signal is never the entry; a shallower pool never looks better; a migration is not a dead coin; a token alive on another pool is not dead; candles are paged back until the entry is covered; a coin with no answer is shown, not dropped; a refused key stops the run.
- Each control was checked by breaking the code on purpose (dropping dead coins, take profit before stop, look-ahead entry, no migration, pool-only survivor test, one page of candles, swallowed fetch errors, stops always at the level, depth band ignored): every break fails at least one test.

## How CoinGecko API is used

All market data comes from CoinGecko's onchain API: `pro-api.coingecko.com/api/v3/onchain` with an Analyst key, `api.coingecko.com/api/v3/onchain` with a Demo key (also from the live site, with the visitor's own key), or the same paths on CoinGecko's public GeckoTerminal route without a key.

| Endpoint | Used for |
|---|---|
| `GET /networks/solana/tokens/{address}/pools` | Find the token's pools, when each was created, today's reserve, price, SOL price and 24 h volume (pool choice, migration, survivor test, depth back-calculation) |
| `GET /networks/solana/pools/{pool}/ohlcv/minute` | Minute candles from an hour before the call to the end of the hold window, including pools that have since died; paged back 1,000 at a time |
| `GET /networks/solana/pools/{SOL/USDC pool}/ohlcv/day` | The SOL price on the day of each call, for the SOL factor in past pool depth (one request per run) |

Answers are cached by request, so a rerun costs no calls; a candle window that has not ended yet is never cached, and pool answers expire after 6 hours. `demo/cache` holds recorded answers (3 Dec 2026) for the demo list, so the demo runs offline. Data shown in the app is attributed "Data by CoinGecko API" with a link, following CoinGecko's attribution guide.

## How Solana is used

- **Solana onchain data**: every call is a Solana token and every price comes from its Solana DEX pool (PumpSwap, Raydium, Meteora, pump.fun).
- **Wallet import** (`src/wallet.ts`): connect Phantom or Solflare (the app only reads the public key; nothing is signed) or paste an address. The app reads the wallet's last 40 transactions over Solana RPC (PublicNode's free endpoint on the live site, because Solana's own public endpoint refuses browser pages; `SOLANA_RPC_URL` locally) (`getSignaturesForAddress`, `getTransaction` with `jsonParsed`) and finds the buys: a token received while the wallet paid SOL, wrapped SOL, USDC or USDT. The network fee is added back, and a token that arrived with only account rent paid (airdrops, spam) is not a buy. The first buy of each token becomes a call.

## Privacy and safety

- Nothing trades and nothing is signed.
- Locally, the CoinGecko key stays in `.env` on the server; the browser never sees it. Never commit `.env`. On the live site, a Demo key you paste stays in your browser and goes only to CoinGecko.
- The live site sends a Content-Security-Policy that lets the page talk only to CoinGecko and the Solana RPC.
- The local server answers only on 127.0.0.1, refuses other Host and Origin headers, accepts JSON only, and checks every token address against the Solana base58 format.
- The demo list is anonymised ("Call 1", "Call 2"): it is a backtest of calls, not a judgement of any person.

## Limits we know about

- Historical pool reserve is not in the candles, so depth is reconstructed. For pools whose liquidity can be added or removed, the result is rougher; the band shows how much it matters.
- A minute candle exists only when someone traded. Quiet minutes are not prices.
- The survivor test uses the pool's state today.
- The public routes (no key) are slow and rate limited; use a key and your own Solana RPC for real lists.

## Project layout

```
src/engine.ts      backtest engine: pure functions, every assumption a parameter
src/data.ts        CoinGecko answers to backtest inputs: pool choice, migration, paging, SOL factor (runs in Node and the browser)
src/coingecko.ts   Node client: pro or Demo key, disk cache
src/browser.ts     browser client for the live site
src/wallet.ts      read-only wallet import over Solana RPC
src/server.ts      local server: page plus /api/check, /api/wallet, /api/demo
src/report.ts      command line report
scripts/build.ts   static site build into dist/ (no dependencies)
web/index.html     the Caller check page
test/              engine, data and wallet tests, with real CoinGecko fixtures
demo/              recorded demo list and answers
```

Data by [CoinGecko API](https://www.coingecko.com/en/api).
