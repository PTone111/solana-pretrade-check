import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { route, options, atomic, parseQuery, _resetGuard } from "../src/server.js";
beforeEach(() => _resetGuard());
import { SCENARIOS } from "./fixtures/scenarios.js";

const MINT = SCENARIOS.safe.mint;
const PAID = { PAYTO_SOLANA: "So11111111111111111111111111111111111111112", SVM_FEE_PAYER: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", PAYTO_BASE: "0x" + "11".repeat(20), FACILITATOR: "https://fac.test" };
const GOOD = btoa(JSON.stringify({ x402Version: 2, accepted: { network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" }, payload: { transaction: "good" } }));
const BAD = btoa(JSON.stringify({ x402Version: 2, accepted: { network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" }, payload: { transaction: "bad" } }));
function fac() {
  const calls = [];
  globalThis.fetch = async (url, opt) => {
    calls.push(String(url)); const b = JSON.parse(opt.body);
    if (url === "https://fac.test/verify") return Response.json({ isValid: b.paymentPayload.payload.transaction === "good" });
    if (url === "https://fac.test/settle") return Response.json({ success: true, transaction: "sig" });
    throw new Error("unexpected " + url);
  };
  return calls;
}
const fakeCheck = async (mint, o) => ({ mint, verdict: "allow", amount: { usd: o.amount_usd } });
const failCheck = async () => { throw new Error("both down"); };
const get = (path, env, headers = {}, check = fakeCheck) => route(new Request("https://svc.test" + path, { headers }), env, { check });
const q = `/v1/pretrade-check?mint=${MINT}&amount_usd=100`;

test("input validation is free and precise", async () => {
  assert.deepEqual(parseQuery(new URLSearchParams("mint=0xabc&amount_usd=-1")).fix.length, 2);
  const r = await get("/v1/pretrade-check?mint=bad&amount_usd=1", PAID); assert.equal(r.status, 400);
});

test("free mode when no payTo configured", async () => {
  const r = await get(q, {}); const j = await r.json();
  assert.equal(r.status, 200); assert.equal(j.verdict, "allow"); assert.match(j.payment, /free/);
});

test("402 challenge lists Solana USDC and Base USDC at $0.01", async () => {
  const r = await get(q, PAID); const j = await r.json();
  assert.equal(r.status, 402); assert.ok(r.headers.get("PAYMENT-REQUIRED"));
  assert.equal(j.accepts.length, 2); assert.equal(j.accepts[0].amount, "10000"); assert.equal(j.accepts[0].extra.feePayer, PAID.SVM_FEE_PAYER);
  assert.equal(options({ PAYTO_SOLANA: "x" }).length, 0, "Solana needs a fee payer");
  assert.equal(atomic({ micro: 10000 }, { decimals: 6 }), "10000");
});

test("paid flow: verify -> compute -> settle -> 200 with PAYMENT-RESPONSE", async () => {
  const calls = fac(); const r = await get(q, PAID, { "PAYMENT-SIGNATURE": GOOD });
  assert.equal(r.status, 200); assert.ok(r.headers.get("PAYMENT-RESPONSE"));
  assert.deepEqual(calls, ["https://fac.test/verify", "https://fac.test/settle"]);
});

test("invalid payment is re-challenged and never settled", async () => {
  const calls = fac(); const r = await get(q, PAID, { "PAYMENT-SIGNATURE": BAD });
  assert.equal(r.status, 402); assert.ok(!calls.includes("https://fac.test/settle"));
});

test("compute failure is not charged", async () => {
  const calls = fac(); const r = await get(q, PAID, { "PAYMENT-SIGNATURE": GOOD }, failCheck); const j = await r.json();
  assert.equal(r.status, 502); assert.equal(j.charged, false); assert.ok(!calls.includes("https://fac.test/settle"));
});

test("free beta: OpenAPI x-price-usd and root price_usd are 0 with no payTo; configured price otherwise", async () => {
  const o = await (await get("/openapi.json", {})).json();
  assert.equal(o.paths["/v1/pretrade-check"].get["x-price-usd"], 0); assert.equal(o.paths["/v1/pretrade-check"].get["x-pricing"], "free beta");
  const root = await (await get("/", {})).json();
  assert.equal(root.endpoints[0].price_usd, 0); assert.equal(root.pricing, "free beta"); assert.match(root.positioning, /safety gate for Solana trading agents/);
  const paid = await (await get("/openapi.json", PAID)).json();
  assert.equal(paid.paths["/v1/pretrade-check"].get["x-price-usd"], 0.01);
});

test("OpenAPI and MCP describe the same tool", async () => {
  const o = await (await get("/openapi.json", {})).json();
  assert.ok(o.paths["/v1/pretrade-check"].get.parameters.find((p) => p.name === "mint").required);
  const rpc = (body) => route(new Request("https://svc.test/mcp", { method: "POST", body: JSON.stringify(body) }), {}, { check: fakeCheck }).then((r) => r.json());
  const list = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(list.result.tools[0].name, "solana_pretrade_check");
  assert.deepEqual(list.result.tools[0].inputSchema.required, ["mint"]);
  const call = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "solana_pretrade_check", arguments: { mint: MINT, amount_usd: 50 } } });
  assert.equal(call.result.structuredContent.verdict, "allow"); assert.equal(call.result.structuredContent.amount.usd, 50);
  const bad = await rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "solana_pretrade_check", arguments: { mint: "x" } } });
  assert.equal(bad.result.isError, true);
});

test("CLI fixture mode: exit code follows verdict, no network", () => {
  const cli = new URL("../bin/cli.js", import.meta.url).pathname;
  const env = { ...process.env, CG_API_KEY: "" };
  for (const [name, code] of [["safe", 0], ["bonding", 1], ["rug", 2]]) {
    const r = spawnSync(process.execPath, [cli, "--fixture", name, "--json"], { env, encoding: "utf8" });
    assert.equal(r.status, code, r.stderr); assert.equal(JSON.parse(r.stdout).verdict, ["allow", "warn", "block"][code]);
  }
  const bad = spawnSync(process.execPath, [cli, "notamint", "--usd", "1"], { env, encoding: "utf8" });
  assert.equal(bad.status, 3);
});

// ---- Solana devnet USDC option. Addresses below are placeholders, not wallets: the all-zero system program id
// (11111111111111111111111111111111) stands in for payTo. No key is generated, nothing is signed, no funds move.
const DEV = { PAYTO_SOLANA_DEVNET: "11111111111111111111111111111111", FACILITATOR: undefined };
const DEV_NET = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
const DEV_USDC = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
const devSig = (net, tx = "good") => btoa(JSON.stringify({ x402Version: 2, accepted: { network: net }, payload: { transaction: tx } }));
function payai() {
  const seen = [];
  globalThis.fetch = async (url, opt) => {
    const u = String(url), b = JSON.parse(opt.body); seen.push({ u, b });
    if (u === "https://facilitator.payai.network/verify") return Response.json({ isValid: b.paymentPayload.payload.transaction === "good", payer: "devpayer" });
    if (u === "https://facilitator.payai.network/settle") return Response.json({ success: true, transaction: "devsig", network: DEV_NET });
    throw new Error("unexpected " + u);
  };
  return seen;
}

test("devnet: 402 offers only devnet USDC at $0.01 with PayAI's devnet fee payer", async () => {
  const r = await get(q, DEV); const j = await r.json();
  assert.equal(r.status, 402); assert.equal(j.x402Version, 2);
  assert.deepEqual(j.accepts, [{ scheme: "exact", network: DEV_NET, amount: "10000", asset: DEV_USDC, payTo: DEV.PAYTO_SOLANA_DEVNET, maxTimeoutSeconds: 300,
    extra: { feePayer: "2wKupLR9q6wXYppw8Gr2NvWxKBUqm4PPJKkQfoxHDBg4" } }]);
  const root = await (await get("/", DEV)).json();
  assert.equal(root.endpoints[0].price_usd, 0.01); assert.match(root.pay_with[0], /devnet test USDC/);
});

test("devnet: receiving address is config only; invalid or missing -> option not offered (free mode)", () => {
  assert.equal(options({}).length, 0);
  assert.equal(options({ PAYTO_SOLANA_DEVNET: "0xabc" }).length, 0);
  assert.equal(options({ PAYTO_SOLANA_DEVNET: DEV.PAYTO_SOLANA_DEVNET, FACILITATOR: "https://other.fac" }).length, 0, "other facilitator needs its own fee payer");
  const o = options({ PAYTO_SOLANA_DEVNET: DEV.PAYTO_SOLANA_DEVNET, FACILITATOR: "https://other.fac", SVM_FEE_PAYER_DEVNET: "So11111111111111111111111111111111111111112" });
  assert.equal(o.length, 1); assert.equal(o[0].extra.feePayer, "So11111111111111111111111111111111111111112");
});

test("devnet paid flow: verify -> compute -> settle with devnet requirements, PAYMENT-RESPONSE returned", async () => {
  const seen = payai(); const r = await get(q, DEV, { "PAYMENT-SIGNATURE": devSig(DEV_NET) });
  assert.equal(r.status, 200); assert.equal((await r.json()).verdict, "allow");
  assert.deepEqual(seen.map((s) => s.u), ["https://facilitator.payai.network/verify", "https://facilitator.payai.network/settle"]);
  for (const s of seen) { assert.equal(s.b.paymentRequirements.network, DEV_NET); assert.equal(s.b.paymentRequirements.asset, DEV_USDC); assert.equal(s.b.paymentRequirements.amount, "10000"); assert.ok(s.b.paymentPayload.resource.url.endsWith("/v1/pretrade-check")); }
  const pr = JSON.parse(atob(r.headers.get("PAYMENT-RESPONSE"))); assert.equal(pr.network, DEV_NET);
});

test("devnet: mainnet payment against a devnet-only config is refused before the facilitator", async () => {
  const seen = payai(); const r = await get(q, DEV, { "PAYMENT-SIGNATURE": devSig("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp") });
  assert.equal(r.status, 402); assert.equal((await r.json()).error, "unsupported_network"); assert.equal(seen.length, 0);
});

test("devnet: bad signature re-challenged, compute failure not settled", async () => {
  let seen = payai(); let r = await get(q, DEV, { "PAYMENT-SIGNATURE": devSig(DEV_NET, "bad") });
  assert.equal(r.status, 402); assert.equal((await r.json()).error, "verify_failed"); assert.ok(!seen.some((s) => s.u.endsWith("/settle")));
  seen = payai(); r = await get(q, DEV, { "PAYMENT-SIGNATURE": devSig(DEV_NET) }, failCheck);
  assert.equal(r.status, 502); assert.equal((await r.json()).charged, false); assert.ok(!seen.some((s) => s.u.endsWith("/settle")));
});

test("MCP tools/call on devnet: PaymentRequired then paid call via _meta['x402/payment']", async () => {
  const rpc = (body) => route(new Request("https://svc.test/mcp", { method: "POST", body: JSON.stringify(body) }), DEV, { check: fakeCheck }).then((r) => r.json());
  const args = { name: "solana_pretrade_check", arguments: { mint: MINT, amount_usd: 100 } };
  const first = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: args });
  assert.equal(first.result.isError, true); assert.equal(first.result.structuredContent.accepts[0].network, DEV_NET);
  payai();
  const paidCall = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { ...args, _meta: { "x402/payment": JSON.parse(atob(devSig(DEV_NET))) } } });
  assert.equal(paidCall.result.structuredContent.verdict, "allow"); assert.equal(paidCall.result._meta["x402/payment-response"].network, DEV_NET);
});
