// Jupiter swap quote = real executable price impact for this buy size (replaces the pool-liquidity estimate when it works).
// Checked 2026-12-11 (Claude, live calls): GET https://lite-api.jup.ag/swap/v1/quote and https://api.jup.ag/swap/v1/quote
// both answered without an API key (rate-limit headers showed 100 req/window). priceImpactPct is a FRACTION:
// $100k USDC -> BONK returned "0.04156", and outAmount was 4.18% below the $100 quote's rate. So percent = value * 100.
// But for long-tail tokens priceImpactPct is not usable on its own: the same thin pump.fun token (UP, ~$8k pool) got
// "0" for $100 in one call and 6.4% for a $1 buy in another (it is measured against Jupiter's own reference price).
// So impact is measured from two quotes: the rate at a tiny reference size vs the rate at the real size,
// impact = 1 - rate_size / rate_ref. Live UP: $100 -> 1.7%, $1000 -> 15.9% (constant product on $8k gives 2.4%/20%).
// priceImpactPct is kept in the result as jupiter_reported_pct; it is used only when the reference quote fails.
// Optional JUP_API_KEY (from portal.jup.ag) switches to api.jup.ag with header x-api-key; we never register one ourselves.
// Any failure returns null so the caller falls back to the pool-liquidity estimate. "No route" is returned as a finding.
import { getJson, HttpError } from "./http.js";
import { WSOL, USDC, USDT } from "./cg.js";

export const JUP = { lite: "https://lite-api.jup.ag/swap/v1/quote", pro: "https://api.jup.ag/swap/v1/quote", slippage_bps: 50 };
const NO_ROUTE = /TOKEN_NOT_TRADABLE|COULD_NOT_FIND_ANY_ROUTE|NO_ROUTES_FOUND|ROUTE_NOT_FOUND/i;

// What the agent pays with: USD buys are quoted from USDC (USDT when the target is USDC), SOL buys from SOL.
export function inputFor(mint, { amountUsd, amountSol, solPriceUsd } = {}) {
  const usd = amountUsd > 0 ? amountUsd : amountSol > 0 && solPriceUsd > 0 ? amountSol * solPriceUsd : null;
  const sol = amountSol > 0 ? amountSol : amountUsd > 0 && solPriceUsd > 0 ? amountUsd / solPriceUsd : null;
  const order = amountSol > 0 ? [[WSOL, sol, 9], [USDC, usd, 6], [USDT, usd, 6]] : [[USDC, usd, 6], [USDT, usd, 6], [WSOL, sol, 9]];
  for (const [m, amt, dec] of order) if (m !== mint && amt > 0) return { inputMint: m, amount: BigInt(Math.round(amt * 10 ** dec)).toString(), decimals: dec, ui_amount: amt };
  return null;
}

export const quoteUrl = (mint, input, { key } = {}) =>
  `${key ? JUP.pro : JUP.lite}?inputMint=${input.inputMint}&outputMint=${mint}&amount=${input.amount}&slippageBps=${JUP.slippage_bps}`;

const REF = { usd: 1, sol: 0.01 };   // reference size: $1, or 0.01 SOL; a tenth of the buy when the buy is smaller
export function refInput(input) {
  const base = input.inputMint === "So11111111111111111111111111111111111111112" ? REF.sol : REF.usd;
  const ui = input.ui_amount > base * 10 ? base : input.ui_amount / 10;
  return { ...input, ui_amount: ui, amount: BigInt(Math.max(1, Math.round(ui * 10 ** input.decimals))).toString() };
}

async function quote(mint, input, key, opts) {
  const url = quoteUrl(mint, input, { key });
  try {
    const r = await getJson(url, { headers: key ? { "x-api-key": key } : {}, fresh_s: 10, stale_s: 0, retries: 0, timeout_ms: opts.timeout_ms ?? 6000, now: opts.now });
    const q = r.data || {};
    const out = Number(q.outAmount);
    if (!(out > 0)) return { url, fail: "bad_quote" };
    return { url, q, rate: out / Number(input.amount) };
  } catch (e) {
    const body = e instanceof HttpError ? e.body : null;
    const code = body && (body.errorCode || body.error);
    if (code && NO_ROUTE.test(String(code))) return { url, no_route: String(code).slice(0, 80) };
    return { url, fail: String(e.message || e).slice(0, 80) };
  }
}

// Returns { method: "jupiter_quote", aggregate_pct, ... } | { no_route: true, code, source } | null (unavailable).
export async function jupiterImpact(mint, sizing, opts = {}) {
  const input = inputFor(mint, sizing);
  if (!input) return null;
  const key = opts.key ?? (globalThis.process ? process.env.JUP_API_KEY : undefined);
  const ref = refInput(input);
  const [main, small] = await Promise.all([quote(mint, input, key, opts), quote(mint, ref, key, opts)]);
  if (main.no_route) return { no_route: true, code: main.no_route, source: main.url };
  if (!main.q) return null;
  const reported = Number(main.q.priceImpactPct) * 100;
  let pct, basis;
  if (small.rate > 0) { pct = Math.max(0, (1 - main.rate / small.rate) * 100); basis = "rate_vs_reference_quote"; }
  else if (Number.isFinite(reported)) { pct = reported; basis = "jupiter_priceImpactPct"; }
  else return null;
  const hops = Array.isArray(main.q.routePlan) ? main.q.routePlan.map((h) => h.swapInfo && h.swapInfo.label).filter(Boolean) : [];
  return {
    method: "jupiter_quote", basis, aggregate_pct: pct, jupiter_reported_pct: Number.isFinite(reported) ? reported : null,
    source: main.url, reference_source: small.rate > 0 ? small.url : null,
    pay: { mint: input.inputMint, amount: input.ui_amount }, reference_pay: ref.ui_amount, out_amount_raw: main.q.outAmount,
    route: [...new Set(hops)], context_slot: main.q.contextSlot ?? null,
    note: `Two Jupiter quotes (ExactIn, ${JUP.slippage_bps} bps): impact = 1 - rate at this size / rate at the reference size.`,
  };
}
