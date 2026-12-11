// Regression tests on real responses captured 2026-12-11 by bin/capture-live.js (CoinGecko Pro on-chain + mainnet
// getAccountInfo). The fetch is replayed from the file: no network. Expectations are what the calibrated checker should
// say about these tokens at the captured moment.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { check } from "../src/check.js";
import { parseInfo } from "../src/cg.js";
import { _clearCache } from "../src/http.js";

const DIR = path.join(path.dirname(new URL(import.meta.url).pathname), "fixtures", "live");
export const load = (name) => JSON.parse(fs.readFileSync(path.join(DIR, `${name}.json`), "utf8"));

export function replay(fx) {
  globalThis.fetch = async (url, opt = {}) => {
    const u = String(url);
    if (u === fx.rpc_url) return Response.json(fx.rpc_getAccountInfo);
    if (fx.responses[u]) return Response.json(fx.responses[u]);
    throw new Error("not in fixture: " + u);
  };
}
async function run(name, amount_usd) {
  _clearCache();
  const fx = load(name); replay(fx);
  return check(fx.mint, { amount_usd, cgKey: "replay", now: Date.parse(fx.captured_at) });
}
const level = (r, id) => (r.checks.find((c) => c.id === id) || {}).level;
const notPass = (r) => r.checks.filter((c) => c.level === "warn" || c.level === "block").map((c) => `${c.id}:${c.level}`).sort();

// [fixture, buy USD, verdict, findings at warn/block level]
const CASES = [
  ["usdc", 100, "warn", ["freeze_authority:warn", "mint_authority:warn"]],
  ["jup", 100, "allow", []],
  ["wsol", 100, "allow", []],
  ["bonk", 100, "allow", []],
  ["bonk", 5000, "warn", ["price_impact:warn"]],
  ["pyusd", 100, "warn", ["ext_permanent_delegate:warn", "freeze_authority:warn", "mint_authority:warn"]],
  ["libra", 100, "block", ["liquidity:block", "price_impact:block", "top10_concentration:block"]],
];
for (const [name, usd, verdict, findings] of CASES) {
  test(`live ${name} $${usd}: ${verdict}`, async () => {
    const r = await run(name, usd);
    assert.equal(r.verdict, verdict, JSON.stringify(notPass(r)));
    assert.deepEqual(notPass(r), findings);
  });
}

test("live: spam pairs do not count as USDC/SOL liquidity", async () => {
  for (const name of ["usdc", "wsol"]) {
    const r = await run(name, 100);
    const ex = r.checks.find((c) => c.id === "pools_excluded");
    assert.ok(ex && ex.value.some((p) => p.reason === "untrusted_pair" && p.reserve_usd > 1e8), `${name}: billion-dollar spam pool excluded`);
    assert.ok(r.estimates.liquidity_usd < 1e8, `${name}: liquidity ${r.estimates.liquidity_usd} not inflated by spam pools`);
  }
});

test("live: LIBRA one-sided and dead pools are excluded with reasons", async () => {
  const r = await run("libra", 100);
  const reasons = new Set(r.checks.find((c) => c.id === "pools_excluded").value.map((p) => p.reason));
  assert.ok(reasons.has("reserve_exceeds_market_cap") && reasons.has("price_outlier"));
  assert.ok(r.estimates.liquidity_usd < 5000);
});

test("live: established tokens get no concentration or age warning", async () => {
  for (const name of ["jup", "wsol", "usdc", "pyusd"]) {
    const r = await run(name, 100);
    assert.equal(r.estimates.established_token, true, name);
    assert.ok(["pass", "info"].includes(level(r, "top10_concentration")), name);
    assert.equal(level(r, "token_age"), "pass", name);
  }
});

test("live: PYUSD Token-2022 extensions decode to the right names", async () => {
  const r = await run("pyusd", 100);
  assert.equal(r.chain.program, "token-2022");
  const names = r.chain.extensions.map((e) => e.name);
  for (const n of ["MintCloseAuthority", "PermanentDelegate", "TransferFeeConfig", "ConfidentialTransferMint", "ConfidentialTransferFeeConfig", "TransferHook", "MetadataPointer", "TokenMetadata"])
    assert.ok(names.includes(n), n);
  assert.ok(!names.some((n) => n.startsWith("Unknown")));
  assert.equal(level(r, "ext_transfer_fee"), "pass");   // 0 bps
  assert.equal(level(r, "ext_unknown"), undefined);
});

test("live: CoinGecko field shapes", () => {
  const info = (name) => { const fx = load(name); const u = Object.keys(fx.responses).find((k) => k.endsWith("/info")); return parseInfo(fx.responses[u], u); };
  const usdc = info("usdc");
  assert.equal(usdc.mint_authority.active, true); assert.equal(usdc.mint_authority.raw, "yes"); assert.equal(usdc.mint_authority.address, null);
  assert.equal(info("jup").mint_authority.active, false);
  assert.equal(info("pyusd").mint_authority.active, null);   // CoinGecko returns null for this Token-2022 mint; RPC decides
  assert.equal(usdc.is_honeypot, null); assert.equal(usdc.is_honeypot_raw, "unknown");
  assert.equal(typeof usdc.top10_pct, "number");
  assert.equal(info("pump_curve").top10_pct, null);   // holder distribution is null for brand-new tokens
  assert.equal(info("jup").developer_holding_pct, 0);
});

test("live: fresh pump.fun tokens never pass", async () => {
  const curve = await run("pump_curve", 20);
  assert.notEqual(curve.verdict, "allow");
  assert.equal(level(curve, "bonding_curve"), "warn");
  const grad = await run("pump_graduated", 20);
  assert.notEqual(grad.verdict, "allow");
  assert.equal(level(grad, "token_age"), "warn");
  assert.equal((await run("pump_graduated", 5000)).verdict, "block");
});
