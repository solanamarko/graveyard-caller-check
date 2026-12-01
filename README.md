# Graveyard: Caller check

**Before you follow a caller, see what following them really returned, with the dead coins counted.**

Memecoin caller channels post their wins. The coins that died quietly disappear from screeners, so every backtest you see is a survivors-only backtest. CoinGecko keeps the dead pools. Graveyard replays each call on its pool's real minute candles, charges fees and slippage on every trade, counts a coin you could not sell as a total loss, and prints two numbers side by side: what a survivors-only backtest says, and what you would really have made.

Built for **Long Tail**, the CoinGecko API x Superteam hackathon on Solana, Trading & Financial Markets track. Every line in this repo was written from 1 December 2026.

![Caller check results](docs/screenshot-results.png)

## Quick start (3 commands)

Needs Node 23.6 or newer (TypeScript runs directly, no build step, no dependencies).

```bash
git clone <this repo> && cd graveyard
cp .env.example .env        # add COINGECKO_API_KEY (optional: the demo works without it)
node --env-file=.env src/server.ts
```

Open http://localhost:8787/?demo to run the recorded demo list, or paste your own calls.

Run the tests:

```bash
node --test test/
```

Command line, for a file of calls (one JSON object per line: `{"mint": "...", "at": <unix seconds>}`):

```bash
node --env-file=.env src/report.ts calls.jsonl --tp 2 --sl 0.5 --hold 6h --size 100 --out report.json
```

## What you get

- **Net return, every coin counted**, after DEX fees, network fees and slippage.
- **Survivors only**: the same rule on the coins whose pools are still alive today. The difference is the **survivorship gap**.
- **A band, not a single number**: the result if pools were half as deep, twice as deep, if dead coins could still be sold at their last price, and if one-candle spikes to the take profit could be sold.
- **Every trade auditable**: tap a row to see the price after the call on a log chart, with the buy and the sell marked.
- **Your own buys**: connect Phantom or Solflare, or paste a wallet address, and your past buys become the list of calls.

![A call that hit 2x and then died](docs/screenshot-chart.png)

## How the numbers are made (and why you can trust them)

Fills are conservative on purpose. The track asks "are the numbers right, and is the risk handled?", so every assumption that can move a result is a parameter and is shown on screen.

| Step | Rule |
|---|---|
| Pool | The pool a buyer would have used at call time: pools created after the call are out; a graduated pool (PumpSwap, Raydium, Meteora) beats the pump.fun curve |
| Entry | Open of the first minute candle that starts at or after call time + delay. Never a price from before the signal |
| Exit | Take profit, stop, or time stop. If one candle touches both the stop and the take profit, the stop is assumed first. A candle that opens beyond a level fills at its open |
| Take profit | Counts only when the minute candle closes at or above the level. A one-candle spike (often a sandwich bot) is not a fill a real seller could get. The band shows the result if spikes could be sold |
| Dead coin | If nobody traded in the hour before the exit time, the position counts as unsellable: zero |
| Still open | A call whose hold window has not ended yet is shown and left out |
| Fees | Per DEX and per side (PumpSwap 0.3%, Raydium 0.25%, pump.fun curve 1%, others 0.3%), plus $0.10 network cost per side |
| Slippage | Constant-product price impact on the pool depth at that moment. For PumpSwap and Raydium pools the depth is worked back from today's reserve: reserve(t) = reserve_now x sqrt(price(t) / price_now). Other pools use a capped share of the previous hour's volume, marked as the rougher estimate |
| Alive today | Pool reserve at least $10k and at least $1k traded in the last 24 hours |

**Tests** (`node --test test/`, 20 tests):
- A real call (CHARM, 18 Sep 2026) replayed on CoinGecko's recorded minute candles matches an independent hand calculation to the cent. Entry at $0.000315. Price spiked to 2x after 70 minutes but closed below it, so the strict rule holds; the stop fires after 126 minutes: −$51.01 on $100. Counting the spike as a fill would have shown +$95.35. That one difference is why the take-profit rule is strict by default.
- Controls that must fail if the engine cheats: a coin with no trade after entry must count as a total loss; a survivors-only list must show a zero gap and adding a dead coin must open one; a candle that started before the signal must never be the entry; a shallower pool must never look better.
- The controls were checked by breaking the engine on purpose (dropping dead coins, checking take profit before the stop, a look-ahead entry): each break fails 1 or 2 tests.

## How CoinGecko API is used

All market data comes from CoinGecko's onchain API (`/onchain/...` on the pro API with a key; the same paths on the public GeckoTerminal route without one):

| Endpoint | Used for |
|---|---|
| `GET /networks/solana/tokens/{address}/pools` | Find the token's pools, when each was created, today's reserve, price and 24 h volume (pool choice, survivor test, depth back-calculation) |
| `GET /networks/solana/pools/{pool}/ohlcv/minute` | Minute candles from an hour before the call to the end of the hold window, including pools that have since died |

Answers are cached on disk by request, so a rerun costs no calls. `demo/cache` holds recorded answers for the demo list, so the demo runs offline. Data shown in the app is attributed "Data by CoinGecko API" with a link, following CoinGecko's attribution guide.

## How Solana is used

- **Solana onchain data**: every call is a Solana token and every price comes from its Solana DEX pool (PumpSwap, Raydium, Meteora, pump.fun).
- **Wallet import** (`src/wallet.ts`): connect Phantom or Solflare (the app only reads the public key; nothing is signed) or paste an address. The server reads the wallet's recent transactions over Solana RPC (`getSignaturesForAddress`, `getTransaction` with `jsonParsed`) and finds the buys: a token received while the wallet paid SOL, wrapped SOL, USDC or USDT. The network fee is added back, and a token that arrived with only account rent paid (airdrops, spam) is not a buy. The first buy of each token becomes a call.

## Privacy and safety

- Nothing trades and nothing is signed.
- The CoinGecko key stays in `.env` on the server; the browser never sees it. Never commit `.env`.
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
src/coingecko.ts   CoinGecko client with disk cache, pool choice
src/wallet.ts      read-only wallet import over Solana RPC
src/server.ts      local server: page plus /api/check, /api/wallet, /api/demo
src/report.ts      command line report
web/index.html     the Caller check page
test/              engine and wallet tests, with real CoinGecko fixtures
demo/              recorded demo list and answers
```

Data by [CoinGecko API](https://www.coingecko.com/en/api).
