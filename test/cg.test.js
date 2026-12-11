import { test } from "node:test";
import assert from "node:assert/strict";
import { authority, honeypot, cgSnapshot, urls, CG_BASE } from "../src/cg.js";
import { installFixture, NOW } from "./fixtures/scenarios.js";
import { _clearCache } from "../src/http.js";

test("authority and honeypot normalisation", () => {
  assert.equal(authority("no").active, false); assert.equal(authority(null).active, null);
  assert.equal(authority("yes").active, true);
  const a = authority("So11111111111111111111111111111111111111112"); assert.equal(a.active, true); assert.ok(a.address);
  assert.equal(honeypot(true), true); assert.equal(honeypot("yes"), true); assert.equal(honeypot("no"), false); assert.equal(honeypot("unknown"), null);
});

test("snapshot: key only in header, every number carries a source URL", async () => {
  _clearCache();
  const { scenario, calls } = installFixture("rug");
  const s = await cgSnapshot(scenario.mint, { key: "SECRET", now: NOW });
  assert.equal(calls.length, 3);
  for (const c of calls) { assert.equal(c.headers["x-cg-pro-api-key"], "SECRET"); assert.ok(!c.url.includes("SECRET")); assert.ok(c.url.startsWith(CG_BASE)); }
  assert.equal(s.info.source, urls.info(scenario.mint));
  assert.equal(s.info.mint_authority.active, false); assert.equal(s.info.freeze_authority.active, true);
  assert.equal(s.info.top10_pct, 85); assert.equal(s.info.developer_holding_pct, 40); assert.equal(s.info.is_honeypot, null);
  assert.equal(s.pools.length, 1); assert.equal(s.pools[0].reserve_usd, 20000); assert.equal(s.pools[0].token_side, "base"); assert.equal(s.pools[0].dex, "Raydium");
  assert.equal(s.pools[0].source, urls.pools(scenario.mint));
  assert.equal(s.price.price_usd, 0.0001); assert.equal(s.price.source, urls.price([scenario.mint]));
});

test("snapshot: second call within 20s is served from cache", async () => {
  _clearCache();
  const { scenario, calls } = installFixture("safe");
  await cgSnapshot(scenario.mint, { key: "k", now: NOW });
  await cgSnapshot(scenario.mint, { key: "k", now: NOW + 20000 });
  assert.equal(calls.length, 3);
});

test("snapshot: upstream failure becomes a per-part error, not a throw", async () => {
  _clearCache();
  const { scenario } = installFixture("safe", { failCg: true });
  const s = await cgSnapshot(scenario.mint, { key: "k", now: NOW });
  assert.ok(s.info.error); assert.ok(s.pools.error); assert.ok(s.price.error);
});
