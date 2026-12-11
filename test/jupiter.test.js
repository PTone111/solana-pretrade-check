// Jupiter quote integration. Quotes were captured live on 2026-12-11 (bin/capture-jupiter.js) and are replayed: no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { check } from "../src/check.js";
import { inputFor, refInput, jupiterImpact } from "../src/jupiter.js";
import { WSOL, USDC, USDT } from "../src/cg.js";
import { _clearCache } from "../src/http.js";
import { load, replay } from "./fixtures/replay.js";

const JUP_MINT = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";
async function run(name, amount_usd, o = {}) {
  _clearCache(); const fx = load(name); replay(fx, o);
  return check(fx.mint, { amount_usd, cgKey: "replay", now: Date.parse(fx.captured_at), jupiter: true });
}
const c = (r, id) => r.checks.find((x) => x.id === id) || {};

test("input side: USD buys pay USDC (USDT for USDC itself), SOL buys pay SOL", () => {
  assert.equal(inputFor(JUP_MINT, { amountUsd: 100 }).inputMint, USDC);
  assert.equal(inputFor(JUP_MINT, { amountUsd: 100 }).amount, "100000000");
  assert.equal(inputFor(USDC, { amountUsd: 100 }).inputMint, USDT);
  assert.deepEqual([inputFor(JUP_MINT, { amountSol: 1.5 }).inputMint, inputFor(JUP_MINT, { amountSol: 1.5 }).amount], [WSOL, "1500000000"]);
  const s = inputFor(WSOL, { amountSol: 2, solPriceUsd: 50 }); assert.equal(s.inputMint, USDC); assert.equal(s.amount, "100000000");
  assert.equal(inputFor(WSOL, { amountSol: 2 }), null, "no SOL price: cannot size a USDC input");
});

test("reference quote is $1 / 0.01 SOL, or a tenth of a smaller buy", () => {
  assert.equal(refInput(inputFor(JUP_MINT, { amountUsd: 100 })).amount, "1000000");
  assert.equal(refInput(inputFor(JUP_MINT, { amountUsd: 5 })).amount, "500000");
  assert.equal(refInput(inputFor(JUP_MINT, { amountSol: 1 })).amount, "10000000");
});

test("live BONK: Jupiter quote replaces the estimate (estimate said warn at $5000, real route says pass)", async () => {
  const r = await run("bonk", 5000);
  const i = r.estimates.price_impact;
  assert.equal(i.method, "jupiter_quote"); assert.equal(i.basis, "rate_vs_reference_quote");
  assert.ok(i.aggregate_pct < 1, String(i.aggregate_pct)); assert.equal(c(r, "price_impact").level, "pass");
  assert.match(c(r, "price_impact").sources[0], /^https:\/\/lite-api\.jup\.ag\/swap\/v1\/quote\?/);
  assert.equal(r.verdict, "allow");
  const big = await run("bonk", 100000);
  assert.ok(big.estimates.price_impact.aggregate_pct > 1 && big.estimates.price_impact.aggregate_pct < 10); assert.equal(big.verdict, "warn");
});

test("live thin pump token: impact grows with size; $5000 blocked on price impact", async () => {
  const small = await run("pump_graduated", 20), mid = await run("pump_graduated", 100), big = await run("pump_graduated", 5000);
  const p = (r) => r.estimates.price_impact.aggregate_pct;
  assert.ok(p(small) < p(mid) && p(mid) < p(big), [p(small), p(mid), p(big)].join(","));
  assert.equal(c(big, "price_impact").level, "block"); assert.equal(big.verdict, "block");
});

test("live LIBRA: Jupiter has no route -> jupiter_route warning, estimate used, still block", async () => {
  const r = await run("libra", 100);
  assert.equal(c(r, "jupiter_route").level, "warn"); assert.match(String(c(r, "jupiter_route").value), /NOT_TRADABLE|ROUTE/);
  assert.equal(r.estimates.price_impact.method, "pool_liquidity_estimate"); assert.equal(r.estimates.price_impact.fallback_reason, "jupiter_no_route");
  assert.equal(r.verdict, "block");
});

test("Jupiter down: falls back to the estimate, verdict unchanged from estimate-only mode", async () => {
  const r = await run("jup", 100, { failHosts: ["jup.ag"] });
  assert.equal(r.estimates.price_impact.method, "pool_liquidity_estimate"); assert.equal(r.estimates.price_impact.fallback_reason, "jupiter_unavailable");
  assert.equal(r.verdict, "allow"); assert.equal(c(r, "jupiter_route").level, undefined);
});

test("USDC target is quoted from USDT", async () => {
  const r = await run("usdc", 100);
  assert.equal(r.estimates.price_impact.pay.mint, USDT); assert.equal(r.verdict, "warn");
});

test("reference quote failure: uses Jupiter's own priceImpactPct (fraction x 100)", async () => {
  _clearCache();
  globalThis.fetch = async (url) => {
    const u = new URL(String(url));
    if (u.searchParams.get("amount") === "1000000") throw new Error("ref down");
    return Response.json({ outAmount: "123", priceImpactPct: "0.0123", routePlan: [{ swapInfo: { label: "Whirlpool" } }] });
  };
  const i = await jupiterImpact(JUP_MINT, { amountUsd: 100 });
  assert.equal(i.basis, "jupiter_priceImpactPct"); assert.ok(Math.abs(i.aggregate_pct - 1.23) < 1e-9); assert.deepEqual(i.route, ["Whirlpool"]);
});
