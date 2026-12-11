# solana-pretrade-check

An AI agent calls this before it buys a Solana token. You give it the token mint and the buy size. It answers **allow / warn / block** for that buy size. Every reason in the answer lists its threshold and its source URL.

Built for the Superteam × CoinGecko Long Tail hackathon (AI agent track). Status: day 1. It runs offline on fixtures only. It has **not** been run against live CoinGecko data yet.

## What it checks

| Check | Source | warn | block |
|---|---|---|---|
| Mint authority active | Solana RPC `getAccountInfo` (cross-checked with CoinGecko `mint_authority`) | established token* | otherwise |
| Freeze authority active | RPC (cross-checked with CoinGecko `freeze_authority`) | established token* | otherwise |
| Token-2022 extensions | RPC: decoded TLV | transfer hook, transfer fee > 1% or fee authority set, pausable | permanent delegate*, default-frozen accounts*, non-transferable, paused, fee > 10% |
| Honeypot flag | CoinGecko token info `is_honeypot` | n/a | flagged |
| Top-10 holder share | CoinGecko `holders.distribution_percentage.top_10` | > 50% | > 80% (info only for established tokens†) |
| Developer holding | CoinGecko `developer_holding_percentage` | > 10% | > 30%* |
| Pool liquidity | CoinGecko token pools `reserve_in_usd`, top 5 qualifying pools‡ | < $50k | < $5k |
| Price impact for this buy size | Jupiter quote if wired, else pool-liquidity estimate | > 1% | > 5% |
| Token age (oldest listed pool, a lower bound) | CoinGecko `pool_created_at` | < 24 h (not for established tokens) | n/a |
| Still on bonding curve | CoinGecko `launchpad_details.completed` | yes | n/a |
| Pool price vs aggregate price | CoinGecko pools vs simple price | gap > 5% | n/a |

\*For an established token (liquidity ≥ $1M and listed or verified on CoinGecko, e.g. USDC or PYUSD), these findings stop at **warn**. Active authorities there mean a central issuer, not a rug setup.

†CoinGecko's top-10 bucket includes pools, exchanges and treasuries. Live values on 2026-12-11 were JUP 64.7%, SOL 59.8%, PYUSD 84.6% and LIBRA 98.8% (the Feb 2025 rug).

‡A pool counts as liquidity only if it is paired with SOL, USDC or USDT and its reserve is no larger than the token's market cap. When two or more pools qualify, a pool must also be priced within 50% of the aggregate price. The rest are listed under `pools_excluded` with a reason. Live data showed why each rule is needed: USDC's and SOL's pool lists were topped by spam pairs reporting $0.8–9.8B; LIBRA had a $20M one-sided pool against a $448k market cap, and its other pools were dead, priced 8–385× off.

Calibration: thresholds were checked on 2026-12-11 against live responses for 8 tokens, which are saved in `test/fixtures/live/` (`bin/capture-live.js`) and replayed in `test/live-replay.test.js`.

When RPC and CoinGecko disagree, the on-chain value wins and the disagreement is shown in the result. If one source fails, its checks become warnings. If both fail, the call errors, and a paid call is not charged.

The estimate: buying x USD against summed quote-side depth q (= reserve/2) gives impact ≈ x / (q + x). This holds for constant-product pools. CLMM/DLMM depth near the price can differ, so treat it as an estimate.

## Use

```bash
export CG_API_KEY=...                 # CoinGecko Pro key (header x-cg-pro-api-key; never put in URLs)
export SOLANA_RPC_URL=...             # optional, default https://api.mainnet-beta.solana.com
node bin/cli.js <mint> --usd 250      # or --sol 1.5 ; --json for machine output
node bin/cli.js --fixture rug         # offline demo: safe|rug|token2022|stablecoin|thin_small|thin_large|honeypot|bonding
npm test
```
Exit code: 0 allow, 1 warn, 2 block, 3 error.

HTTP / MCP (`src/server.js`, Workers-style `fetch` handler, not deployed): `GET /v1/pretrade-check?mint=..&amount_usd=..`, `GET /openapi.json`, `POST /mcp` (tool `solana_pretrade_check`). With no `PAYTO_*` set it is free. With `PAYTO_SOLANA` + `SVM_FEE_PAYER` and/or `PAYTO_BASE` it charges $0.01 per call through x402 v2. The x402 plumbing is copied from `projects/x402-seller-bsc`. The Solana payment leg is untested.

## Layout
- `src/http.js`: cached JSON fetch (memory + optional KV; fresh, then stale on failure)
- `src/cg.js`: CoinGecko Pro on-chain: token info, pools, price
- `src/solana.js`: read-only RPC, SPL / Token-2022 mint decoder (no dependencies)
- `src/check.js`: verdict logic and thresholds (`CFG`)
- `src/server.js`: HTTP + x402 + MCP + OpenAPI
- `bin/cli.js`: command line
- `test/`: offline fixtures (synthetic) and unit tests

Not financial advice. Read-only: places no orders, holds no keys.
