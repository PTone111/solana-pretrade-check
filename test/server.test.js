import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { route, options, atomic, parseQuery } from "../src/server.js";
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
