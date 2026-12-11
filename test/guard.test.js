import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { route, _resetGuard } from "../src/server.js";
import { SCENARIOS } from "./fixtures/scenarios.js";

const MINT = SCENARIOS.safe.mint;
const DEV = { PAYTO_SOLANA_DEVNET: "3wRBm8vRwy2TFfkDXNgxyBLA6cbcn814hyRpV9EHT8aB" };
beforeEach(() => _resetGuard());
function counter() { const c = { n: 0 }; c.check = async (mint, o) => { c.n++; return { mint, verdict: "allow", amount: { usd: o.amount_usd } }; }; return c; }
const call = (amt, ip, deps, env = {}) => route(new Request(`https://svc.test/v1/pretrade-check?mint=${MINT}&amount_usd=${amt}`, { headers: ip ? { "cf-connecting-ip": ip } : {} }), env, deps);

test("free mode caches results per (mint, amount); a cached hit makes no upstream call", async () => {
  const c = counter(); let t = 1000; const deps = { check: c.check, now: () => t };
  const a = await (await call(100, "1.1.1.1", deps)).json();
  assert.equal(a.cache.hit, false); assert.equal(a.verdict, "allow");
  t += 60000; const b = await (await call(100, "2.2.2.2", deps)).json();
  assert.equal(b.cache.hit, true); assert.equal(b.cache.age_s, 60); assert.equal(c.n, 1);
  await call(200, "1.1.1.1", deps); assert.equal(c.n, 2, "different amount is a new check");
  t += 300001; await call(100, "1.1.1.1", deps); assert.equal(c.n, 3, "expired after 300 s");
});

test("free mode limits new checks per IP; cached hits and other IPs are not blocked", async () => {
  const c = counter(); let t = 0; const deps = { check: c.check, now: () => t };
  for (let i = 1; i <= 10; i++) assert.equal((await call(i, "9.9.9.9", deps)).status, 200);
  const r = await call(11, "9.9.9.9", deps); const j = await r.json();
  assert.equal(r.status, 429); assert.equal(j.error, "rate_limited"); assert.ok(Number(r.headers.get("retry-after")) > 0); assert.equal(c.n, 10);
  assert.equal((await call(1, "9.9.9.9", deps)).status, 200, "cached result still served");
  assert.equal((await call(11, "8.8.8.8", deps)).status, 200, "other IP unaffected");
  t += 60001; assert.equal((await call(12, "9.9.9.9", deps)).status, 200, "window slides");
});

test("global per-isolate cap and env overrides", async () => {
  const c = counter(); const deps = { check: c.check, now: () => 0 };
  const env = { RATE_GLOBAL_PER_MIN: "3", RATE_PER_IP_PER_MIN: "100" };
  for (let i = 1; i <= 3; i++) assert.equal((await call(i, "10.0.0." + i, deps, env)).status, 200);
  assert.equal((await call(4, "10.0.0.4", deps, env)).status, 429);
});

test("failed checks are not cached; MCP calls carry the client IP", async () => {
  let n = 0; const flaky = async (mint, o) => { if (n++ === 0) throw new Error("down"); return { mint, verdict: "warn", amount: { usd: o.amount_usd } }; };
  assert.equal((await call(5, "3.3.3.3", { check: flaky, now: () => 0 })).status, 502);
  assert.equal((await (await call(5, "3.3.3.3", { check: flaky, now: () => 0 })).json()).verdict, "warn");
  _resetGuard(); const c = counter(); const deps = { check: c.check, now: () => 0 };
  const mcp = (i) => route(new Request("https://svc.test/mcp", { method: "POST", headers: { "cf-connecting-ip": "7.7.7.7" }, body: JSON.stringify({ jsonrpc: "2.0", id: i, method: "tools/call", params: { name: "solana_pretrade_check", arguments: { mint: MINT, amount_usd: i } } }) }), {}, deps).then((r) => r.json());
  for (let i = 1; i <= 10; i++) assert.ok(!(await mcp(i)).result.isError);
  assert.equal((await call(99, "7.7.7.7", deps)).status, 429, "MCP and HTTP share the IP budget");
});

test("paid mode bypasses the free-mode guard (still asks for payment)", async () => {
  const c = counter();
  assert.equal((await call(100, "1.1.1.1", { check: c.check }, DEV)).status, 402); assert.equal(c.n, 0);
});

test("uses Workers Rate Limiting bindings as an extra layer", async () => {
  const c = counter(); const seen = []; let allow = true;
  const env = { RATE_LIMITER: { limit: async (o) => { seen.push(o.key); return { success: allow }; } }, GLOBAL_LIMITER: { limit: async (o) => { seen.push(o.key); return { success: true }; } } };
  assert.equal((await call(1, "4.4.4.4", { check: c.check, now: () => 0 }, env)).status, 200);
  assert.deepEqual(seen, ["ip:4.4.4.4", "all"]);
  allow = false; const r = await call(2, "4.4.4.4", { check: c.check, now: () => 0 }, env);
  assert.equal(r.status, 429); assert.equal(c.n, 1);
});

test("edge-cache counter catches sequential calls even when the binding always allows", async () => {
  const store = new Map();
  globalThis.caches = { default: { match: async (r) => (store.has(r.url) ? new Response(store.get(r.url)) : undefined), put: async (r, res) => { store.set(r.url, await res.text()); } } };
  try {
    const c = counter(); const env = { RATE_LIMITER: { limit: async () => ({ success: true }) } };
    for (let i = 1; i <= 10; i++) { _resetGuard(); assert.equal((await call(i, "5.5.5.5", { check: c.check, now: () => 1000 }, env)).status, 200); }
    _resetGuard(); const r = await call(11, "5.5.5.5", { check: c.check, now: () => 1000 }, env);
    assert.equal(r.status, 429, "isolate memory was reset each time, so the edge counter must catch it");
    _resetGuard(); const hit = await (await call(3, "6.6.6.6", { check: c.check, now: () => 2000 }, env)).json();
    assert.equal(hit.cache.hit, true, "result served from edge cache after isolate reset"); assert.equal(c.n, 10);
  } finally { delete globalThis.caches; }
});
