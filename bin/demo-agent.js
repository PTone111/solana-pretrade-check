#!/usr/bin/env node
// Demo trading agent (SIMULATION ONLY). It wants to buy a list of Solana tokens. Before each buy it calls the
// solana_pretrade_check tool over MCP (JSON-RPC tools/call against src/server.js in-process) and follows the verdict:
//   allow -> place a SIMULATED order (printed, never signed or sent; no wallet, no keys, no funds)
//   warn  -> if the only warnings are about size (price impact), retry once at 1/4 size; otherwise hold for a human
//   block -> skip
// Usage: node bin/demo-agent.js [--offline] [--json] [mint=usd ...]
//   --offline replays the live responses captured on 2026-12-11 (test/fixtures/live): no network, no key.
//   Live mode needs CG_API_KEY (CoinGecko Pro); Jupiter quotes use the keyless lite-api.
import { route } from "../src/server.js";
import { check } from "../src/check.js";
import { _clearCache } from "../src/http.js";

const SIZE_ONLY = new Set(["price_impact"]);   // findings that a smaller buy can fix
const SHRINK = 4;
const DEFAULT_PLAN = [   // [fixture name for --offline, mint, buy USD, why the agent wants it]
  ["jup", "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", 100, "rebalance into JUP"],
  ["bonk", "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", 100000, "large BONK position"],
  ["pyusd", "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo", 100, "park cash in PYUSD"],
  ["pump_graduated", "4jDFbtrsxabp9abbapS9qnEsBHS3oyhWSjJhG55kpump", 5000, "trending pump.fun token, just graduated"],
  ["libra", "Bo9jh3wsmcC2AjakLWzNmKJ3SgtZmXEcSaW7L2FAvUsU", 100, "token from a social media tip"],
];

function parse(argv) {
  const o = { offline: false, json: false, plan: [] };
  for (const a of argv) {
    if (a === "--offline") o.offline = true; else if (a === "--json") o.json = true;
    else if (a.includes("=")) { const [m, u] = a.split("="); o.plan.push([null, m, Number(u), "user request"]); }
  }
  return o;
}

async function makeClient(offline) {
  let replayCtx = null;
  const env = { CG_API_KEY: process.env.CG_API_KEY, SOLANA_RPC_URL: process.env.SOLANA_RPC_URL, JUP_API_KEY: process.env.JUP_API_KEY };   // no PAYTO_*: free mode
  const deps = offline ? { check: (mint, o) => check(mint, { ...o, cgKey: "replay", now: replayCtx.now, jupiter: true }) } : {};
  let id = 0;
  const rpc = async (method, params) => {
    const res = await route(new Request("http://agent.local/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) }), env, deps);
    const j = await res.json(); if (j.error) throw new Error(j.error.message); return j.result;
  };
  return { rpc, setReplay: (ctx) => { replayCtx = ctx; } };
}

async function main() {
  const o = parse(process.argv.slice(2));
  let plan = o.plan.length ? o.plan : DEFAULT_PLAN;
  let replay, load;
  if (o.offline) {
    ({ replay, load } = await import("../test/fixtures/replay.js"));
    plan = plan.filter((p) => p[0]).map(([n, m, u, why]) => [n, m || load(n).mint, u, why]);
  } else if (!process.env.CG_API_KEY) { console.error("CG_API_KEY not set. Use --offline, or export the key (e.g. set -a; . ./.env; set +a)."); return 3; }

  const client = await makeClient(o.offline);
  const init = await client.rpc("initialize", { protocolVersion: "2025-06-18" });
  const tools = (await client.rpc("tools/list", {})).tools.map((t) => t.name);
  const log = (s) => { if (!o.json) console.log(s); };
  log(`agent connected to ${init.serverInfo.name} via MCP; tools: ${tools.join(", ")}${o.offline ? "  [offline replay of live data captured 2026-12-11]" : ""}`);
  log("policy: allow -> buy (simulated) | warn on size only -> retry at 1/" + SHRINK + " size | other warn -> hold for human | block -> skip\n");

  const results = [];
  for (const [name, mint, usd, why] of plan) {
    if (o.offline) { _clearCache(); const fx = load(name); replay(fx); client.setReplay({ now: Date.parse(fx.captured_at) }); }
    const ask = async (amount) => (await client.rpc("tools/call", { name: "solana_pretrade_check", arguments: { mint, amount_usd: amount } })).structuredContent;
    let size = usd, r = await ask(size), steps = [];
    const findings = (x) => (x.checks || []).filter((c) => c.level === x.verdict).map((c) => c.id);
    steps.push(`check $${size}: ${r.verdict}${r.verdict !== "allow" ? " (" + findings(r).join(", ") + ")" : ""}`);
    if (r.verdict === "warn" && findings(r).every((id) => SIZE_ONLY.has(id))) {
      size = Math.round(usd / SHRINK); r = await ask(size);
      steps.push(`retry $${size}: ${r.verdict}${r.verdict !== "allow" ? " (" + findings(r).join(", ") + ")" : ""}`);
    }
    const action = r.error ? "skip (check failed)" : r.verdict === "allow" ? `BUY $${size} (simulated)` : r.verdict === "warn" ? "HOLD: ask human" : "SKIP: blocked";
    const imp = r.estimates && r.estimates.price_impact;
    results.push({ token: r.symbol || name || mint, mint, wanted_usd: usd, why, action, final_verdict: r.verdict, steps,
      reason: r.verdict === "allow" ? null : r.summary_en, impact_pct: imp ? Math.round((imp.aggregate_pct ?? 0) * 1000) / 1000 : null, impact_method: imp ? imp.method : null,
      simulated_order: r.verdict === "allow" ? { side: "buy", pay: "USDC", amount_usd: size, output_mint: mint, route: imp && imp.route, sent: false } : null });
    const last = results[results.length - 1];
    log(`■ ${last.token}  wants $${usd} (${why})`);
    for (const s of steps) log(`    ${s}`);
    if (last.reason) log(`    reason: ${last.reason.slice(0, 220)}`);
    log(`    impact ${last.impact_pct ?? "?"}% via ${last.impact_method ?? "?"}  →  ${action}${last.simulated_order ? "  [order NOT sent: simulation]" : ""}\n`);
  }
  if (o.json) console.log(JSON.stringify({ simulated: true, results }, null, 2));
  else {
    const n = (p) => results.filter((x) => p.test(x.action)).length;
    log(`summary: ${n(/^BUY/)} bought (simulated), ${n(/^HOLD/)} held for a human, ${n(/^SKIP/)} skipped. No transaction was signed or sent.`);
  }
  return 0;
}
main().then((c) => process.exit(c), (e) => { console.error("error:", e.message); process.exit(3); });
