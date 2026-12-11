# solana-pretrade-check

**An open-source pre-trade safety gate for Solana trading agents. Free during beta.**

Before an AI agent buys a Solana token, it calls this check with the token mint and the buy size. It gets back **allow / warn / block** for that size. Each reason includes its threshold and the source URL it came from.

Built for the Superteam × CoinGecko Long Tail hackathon (AI agent track). Read-only: it places no orders, holds no keys and moves no funds. It is not financial advice.

```
agent wants to buy X for $N ──► solana_pretrade_check(mint, amount_usd)  (MCP tool / HTTP / CLI)
                                   ├─ CoinGecko Pro on-chain API: honeypot flag, holders, developer share, pools, price
                                   ├─ Solana RPC getAccountInfo: mint/freeze authority, Token-2022 extensions (decoded here)
                                   └─ Jupiter quote: real price impact for this buy size (fallback: pool-liquidity estimate)
                                 ◄── verdict + checks[] (level, value, threshold, sources[])
allow → buy · warn → shrink or ask a human · block → don't buy
```

Data provided by [CoinGecko](https://www.coingecko.com/en/api/?utm_source=solana-pretrade-check&utm_medium=referral) · Live demo (free beta): https://solana-pretrade-check.x402-bsc-tools.workers.dev

## Screenshots

These frames come from the demo video. Each one shows a real response captured on 2026-12-11 (07:04 UTC): three from the live API, one from a live demo-agent run, and the MCP `tools/list`. The 402 challenge comes from a local server with `PAYTO_SOLANA_DEVNET` set.

| | |
|---|---|
| ![LIBRA: block](docs/screenshots/libra-block.png) LIBRA $100 → **block** (top-10 98.77%, liquidity $2,763, no Jupiter route); each row lists its threshold and source request | ![USDC: warn](docs/screenshots/usdc-warn.png) USDC $100 → **warn** (issuer mint/freeze authority, capped at warn for an established token) |
| ![Demo agent](docs/screenshots/demo-agent.png) Demo agent over MCP: 2 bought, 1 held, 2 skipped, no orders sent | ![MCP and x402](docs/screenshots/mcp-x402.png) MCP `tools/list` (live) and the x402 Solana devnet USDC challenge (local) |

## Quick start

```bash
npm test                                   # 75 offline tests, no network, no key
node bin/demo-agent.js --offline           # demo agent on replayed live data (captured 2026-12-11)
node bin/cli.js --fixture rug              # offline synthetic scenarios: safe|rug|token2022|stablecoin|thin_small|thin_large|honeypot|bonding

cp .env.example .env                       # then put your CoinGecko key in CG_API_KEY
set -a; . ./.env; set +a
node bin/cli.js JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN --usd 100      # or --sol 1.5; --json; --no-jupiter
node bin/demo-agent.js                     # same demo agent on live data
```
CLI exit code: 0 allow, 1 warn, 2 block, 3 error. Node ≥ 20, no dependencies.

## How it uses CoinGecko

Attribution: every response includes `attribution` ("Powered by Coingecko API" with a link, following the [attribution guide](https://brand.coingecko.com/resources/attribution-guide)). The service root (`GET /`) carries it too, and the CLI prints it under each result.

All calls go to the CoinGecko Pro on-chain (GeckoTerminal) API at `https://pro-api.coingecko.com/api/v3/onchain`. The key goes only in the `x-cg-pro-api-key` header, so the source URLs shown to callers never contain it (`src/cg.js`).

| Endpoint | Fields used | Used for |
|---|---|---|
| `/networks/solana/tokens/{mint}/info` | `mint_authority`, `freeze_authority`, `is_honeypot`, `holders.distribution_percentage.top_10`, `developer_holding_percentage`, `launchpad_details`, `gt_verified`, `coingecko_coin_id` | honeypot, concentration, developer share, bonding curve, “established token” test, cross-check of on-chain authorities |
| `/networks/solana/tokens/{mint}/pools?include=dex,base_token,quote_token` | `reserve_in_usd`, `base_token_price_usd`, `pool_created_at`, quote token, `community_sus_report` | liquidity (only real SOL/USDC/USDT pairs), token age, price consistency, fallback price-impact estimate |
| `/simple/networks/solana/token_price/{mint}` | price, `market_cap_usd`, `total_reserve_in_usd` | buy size in USD, spam-pool and dead-pool filters |

Responses are cached for 60 s and served stale for up to 15 min if CoinGecko fails (`src/http.js`).

## How it uses Solana

- **RPC (read-only)**: one `getAccountInfo` per mint (`src/solana.js`). SPL and Token-2022 mints are decoded here, with no `@solana/web3.js` dependency. This covers mint and freeze authority plus the Token-2022 extensions: permanent delegate, transfer fee, transfer hook, default-frozen accounts, pausable, non-transferable and mint-close authority. When RPC and CoinGecko disagree, the on-chain value wins and the disagreement appears in the result.
- **Jupiter quote** (`src/jupiter.js`): `GET https://lite-api.jup.ag/swap/v1/quote` works without a key. If `JUP_API_KEY` is set, it uses `api.jup.ag` instead. Price impact is measured from two quotes: impact = 1 − (rate at the buy size ÷ rate at $1 or 0.01 SOL). Jupiter's own `priceImpactPct` was unreliable for long-tail tokens. On 2026-12-11 the same thin pump.fun token showed 0% for a $100 buy in one call and 6.4% for a $1 buy in another, so that field is only reported. If Jupiter finds no route (e.g. LIBRA: `TOKEN_NOT_TRADABLE`), the result gets a `jupiter_route` warning. If Jupiter is down, the check falls back to the pool-liquidity estimate: impact ≈ x / (q + x), where q is half the qualifying reserve.
- **x402 payment on Solana devnet** (`src/server.js`): see below.

## What it checks

| Check | Source | warn | block |
|---|---|---|---|
| Mint authority active | RPC (cross-checked with CoinGecko) | established token* | otherwise |
| Freeze authority active | RPC (cross-checked with CoinGecko) | established token* | otherwise |
| Token-2022 extensions | RPC: decoded TLV | transfer hook, fee > 1% or fee authority set, pausable | permanent delegate*, default frozen*, non-transferable, paused, fee > 10% |
| Honeypot flag | CoinGecko `is_honeypot` | n/a | flagged |
| Top-10 holder share | CoinGecko holders | > 50% | > 80% (info only for established tokens) |
| Developer holding | CoinGecko | > 10% | > 30%* |
| Pool liquidity (SOL/USDC/USDT pairs, spam and dead pools removed) | CoinGecko pools | < $50k | < $5k |
| Price impact for this buy size | Jupiter two-quote, else estimate | > 1% | > 5% |
| No Jupiter route | Jupiter | yes | n/a |
| Token age (lower bound) | CoinGecko `pool_created_at` | < 24 h | n/a |
| Still on bonding curve | CoinGecko `launchpad_details` | yes | n/a |
| Top-pool vs aggregate price gap | CoinGecko | > 5% | n/a |

\*An established token has ≥ $1M liquidity and is listed or verified on CoinGecko (e.g. USDC, PYUSD). For these tokens the starred findings stop at **warn**: a central issuer, not a rug setup. If an established token has a transfer-fee authority set, it is only reported (info, or pass at a 0% fee), not warned, unless the fee itself exceeds 1%.

Thresholds were calibrated on 2026-12-11 against live data for 8 tokens: USDC, JUP, SOL, BONK, PYUSD, LIBRA, and two pump.fun tokens (one just graduated, one still on its bonding curve). The responses are saved in `test/fixtures/live/` and replayed by the tests.

## Demo agent (`bin/demo-agent.js`, simulation only)

The demo agent connects to the check over MCP (`initialize`, `tools/list`, `tools/call`) and works through a shopping list:

| Wants | Check result | Agent action |
|---|---|---|
| JUP $100 | allow | buy (simulated) |
| BONK $100,000 | warn: price impact ~4% | retries at $25,000 → allow → buy $25,000 (simulated) |
| PYUSD $100 | warn: issuer can mint, freeze and move tokens (permanent delegate) | hold, ask a human |
| UP (pump.fun, just graduated) $5,000 | block: price impact ~50% | skip |
| LIBRA $100 | block: top-10 holders own 98.8%, $2.8k liquidity, no Jupiter route | skip |

No order is signed or sent. The printed order has `sent: false`.

## HTTP, MCP and x402

`src/server.js` is a Cloudflare Workers `fetch` handler (config in `wrangler.toml`). Live demo: https://solana-pretrade-check.x402-bsc-tools.workers.dev. **Free during beta**: the check route returns the verdict directly, no payment or wallet needed. It serves:
- `GET /v1/pretrade-check?mint=..&amount_usd=..` (or `amount_sol`)
- `GET /openapi.json`
- `POST /mcp` (tool `solana_pretrade_check`)

**Free beta limits** (free mode only): results are cached for 300 s per mint and amount (`cache.hit` in the response), and each client IP may start at most 10 new checks per minute (HTTP 429 with `retry_after_s` beyond that; cached results are not counted). There is also a cap of 120 new checks per minute overall. On Cloudflare the results and the per-minute counters are kept in the edge cache (per Cloudflare location), with the Workers Rate Limiting bindings (`RATE_LIMITER`, `GLOBAL_LIMITER` in `wrangler.toml`) as an extra layer; in Node and tests the same limits run in memory. A parallel burst can slip a few extra calls through. It is a simple guard against scripted abuse of the CoinGecko quota, not an exact global quota. Tunable with `RESULT_CACHE_S`, `RATE_PER_IP_PER_MIN`, `RATE_GLOBAL_PER_MIN`.

`/openapi.json` reports `x-price-usd: 0` (`x-pricing: "free beta"`) and `GET /` reports `price_usd: 0` while no payment address is configured. No payment address is configured on the live service.

The x402 payment code is kept for later but is off. Setting `PAYTO_SOLANA_DEVNET` would turn on x402 devnet billing (test USDC only).

Payment when switched on (x402 v2, `exact` scheme; off during the free beta). The flow is the one used in our earlier x402 seller: 402 challenge → facilitator `/verify` → compute → `/settle` → 200 + `PAYMENT-RESPONSE`. Invalid input, an unsupported network, a failed verify or a failed computation is never charged.

| Env | Option offered |
|---|---|
| no `PAYTO_*` | free mode (`payment: "free (no payTo configured)"`) |
| `PAYTO_SOLANA_DEVNET` | **Solana devnet USDC** `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU`, network `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1`, fee payer = PayAI devnet fee payer (read from `facilitator.payai.network/supported` on 2026-12-11) unless `SVM_FEE_PAYER_DEVNET` is set |
| `PAYTO_SOLANA` + `SVM_FEE_PAYER` | Solana mainnet USDC |
| `PAYTO_BASE` | Base USDC |

The receiving addresses are configuration only. This repository never creates, stores or uses a wallet or private key. The devnet flow is covered by tests with a mocked facilitator. It has **not** been run end to end with a real devnet payment.

## Deploy

```
npm test
npx wrangler secret put CG_API_KEY   # stored as a Worker secret, never in a file
npx wrangler deploy
```

`wrangler.toml` sets no payment address, so the deployed service runs as a free beta (with the limits above). Setting `PAYTO_SOLANA_DEVNET` (a devnet test-USDC receiving address, under `[vars]`) would turn on x402 devnet billing: the check route would then ask for the code's test price in Solana devnet USDC, which has no real value.

## What is new since 2026-12-01

The project was started on **2026-12-11**. All code in this repository was written for this hackathon:
- `src/cg.js`, `src/solana.js` (SPL / Token-2022 decoder), `src/check.js` (rules, spam/one-sided/dead-pool filters, calibration), `src/jupiter.js` (two-quote impact), `bin/cli.js`, `bin/demo-agent.js`, `bin/capture-live.js`, `bin/capture-jupiter.js`, all tests and live fixtures.
- Adapted from our earlier, separate project `x402-seller-bsc` (BSC/Base x402 seller, built before 2026-12-01): the shape of the x402 payment flow, the MCP/OpenAPI wrapper and the cached-fetch helper (`src/http.js`). The project rewrote these for Solana (devnet/mainnet options, fee payer, Solana-specific tool description).

## Layout
- `src/http.js`: cached JSON fetch
- `src/cg.js`: CoinGecko Pro on-chain
- `src/solana.js`: RPC + mint decoder
- `src/jupiter.js`: Jupiter quotes
- `src/check.js`: verdict logic (`CFG` thresholds)
- `src/server.js`: HTTP, x402, MCP, OpenAPI
- `bin/`: CLI, demo agent, live capture tools
- `test/`: unit tests, synthetic scenarios, live replays

## Known limits
- CoinGecko returned `is_honeypot: "unknown"` for every sampled Solana token. The honeypot rule has not been seen firing on live data.
- Token age is a lower bound: the pools endpoint lists at most 20 pools, ranked by activity.
- Jupiter lite-api is keyless today. If Jupiter starts requiring a key, the check falls back to the estimate until `JUP_API_KEY` is set.
- The x402 devnet and mainnet Solana payment legs are tested only against a mocked facilitator.

## License

MIT, see `LICENSE`.
