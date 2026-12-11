import { test } from "node:test";
import assert from "node:assert/strict";
import { check, estimateImpact, CFG } from "../src/check.js";
import { SCENARIOS, installFixture, NOW } from "./fixtures/scenarios.js";
import { _clearCache } from "../src/http.js";

async function run(name, extra = {}, fx = {}) {
  _clearCache();
  const { scenario } = installFixture(name, fx);
  return check(scenario.mint, { amount_usd: scenario.amount_usd, cgKey: "k", now: NOW, ...extra });
}
const ids = (r, level) => r.checks.filter((c) => c.level === level).map((c) => c.id).sort();

for (const [name, s] of Object.entries(SCENARIOS)) {
  test(`fixture ${name}: verdict ${s.expect}`, async () => {
    const r = await run(name);
    assert.equal(r.verdict, s.expect, JSON.stringify(r.checks.filter((c) => c.level !== "pass"), null, 1));
    for (const c of r.checks) if (c.level !== "info" && !["coingecko_info", "amount_usd"].includes(c.id)) assert.ok(c.sources.length, `${c.id} has a source`);
  });
}

test("rug: chain wins over CoinGecko, every reason listed", async () => {
  const r = await run("rug");
  assert.deepEqual(ids(r, "block"), ["developer_holding", "freeze_authority", "mint_authority", "top10_concentration"]);
  assert.equal(r.checks.find((c) => c.id === "price_impact").level, "warn");
  assert.ok(r.checks.some((c) => c.id === "source_mismatch_mint_authority"));
  assert.ok(ids(r, "warn").includes("token_age"));
  assert.match(r.summary_zh, /^【拦截】/);
});

test("token-2022: permanent delegate blocks, transfer fee and hook warn", async () => {
  const r = await run("token2022");
  assert.ok(ids(r, "block").includes("ext_permanent_delegate"));
  assert.ok(ids(r, "warn").includes("ext_transfer_fee")); assert.ok(ids(r, "warn").includes("ext_transfer_hook"));
});

test("stablecoin: established issuer caps authority findings at warn", async () => {
  const r = await run("stablecoin");
  assert.equal(r.estimates.established_token, true);
  assert.equal(r.checks.find((c) => c.id === "mint_authority").level, "warn");
});

test("same token, verdict depends on buy size", async () => {
  const small = await run("thin_small"), large = await run("thin_large");
  assert.equal(small.verdict, "allow"); assert.equal(large.verdict, "block");
  assert.equal(large.checks.find((c) => c.id === "price_impact").level, "block");
  assert.equal(large.estimates.price_impact.method, "pool_liquidity_estimate");
});

test("amount in SOL is converted with the CoinGecko SOL price", async () => {
  const r = await run("safe", { amount_usd: undefined, amount_sol: 2 });
  assert.equal(r.amount.sol_price_usd, 150); assert.equal(r.amount.usd, 300);
});

test("no CoinGecko key: RPC checks still run, missing parts are warnings", async () => {
  const r = await run("safe", { cgKey: undefined });
  assert.equal(r.verdict, "warn");
  assert.ok(ids(r, "warn").includes("coingecko_info"));
  assert.equal(r.checks.find((c) => c.id === "mint_authority").level, "pass");
});

test("RPC down: falls back to CoinGecko authority flags", async () => {
  const r = await run("rug", {}, { failRpc: true });
  assert.equal(r.checks.find((c) => c.id === "freeze_authority").level, "block");
  assert.ok(r.chain.error);
});

test("both sources down: throws (so a paid call is not charged)", async () => {
  await assert.rejects(run("safe", {}, { failRpc: true, failCg: true }));
});

test("unknown mint returns 404 marker", async () => {
  _clearCache(); installFixture("safe");
  const r = await check("So11111111111111111111111111111111111111112", { amount_usd: 10, cgKey: "k", now: NOW });
  assert.equal(r._status, 404);
});

test("Jupiter quote hook is used when supplied", async () => {
  const r = await run("thin_large", { jupiter: async () => ({ method: "jupiter_quote", price_impact_pct: 0.5, source: "https://jup.test/quote" }) });
  assert.equal(r.checks.find((c) => c.id === "price_impact").level, "pass");
});

test("impact estimate math", () => {
  const P = (r) => ({ reserve_usd: r, counterpart_trusted: true });
  const e = estimateImpact(1000, [P(100000), P(100000), P(10)]);
  assert.equal(e.pools_used, 2); assert.ok(Math.abs(e.aggregate_pct - (1000 / 101000) * 100) < 1e-9);
  assert.ok(e.best_pool_pct > e.aggregate_pct);
  assert.equal(estimateImpact(1000, []), null);
  assert.ok(CFG.price_impact_pct.block_above > CFG.price_impact_pct.warn_above);
});

test("every result carries the CoinGecko attribution (attribution guide wording + link)", async () => {
  const { ATTRIBUTION } = await import("../src/check.js");
  assert.equal(ATTRIBUTION.text, "Powered by Coingecko API");
  assert.match(ATTRIBUTION.url, /^https:\/\/www\.coingecko\.com\/en\/api\//);
});
