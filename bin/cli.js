#!/usr/bin/env node
// Command line: solana-pretrade-check <mint> (--usd N | --sol N) [--json] [--rpc URL] [--fixture NAME]
// Live mode needs CG_API_KEY (CoinGecko Pro). Without it the CoinGecko checks are skipped and reported as warnings.
// --fixture runs one of the offline scenarios in test/fixtures (no network).
import { check } from "../src/check.js";
import { isMint } from "../src/solana.js";

const HELP = `Usage: solana-pretrade-check <mint> (--usd N | --sol N) [--json] [--rpc URL] [--no-jupiter]
       solana-pretrade-check --fixture <safe|rug|token2022|stablecoin|thin_small|thin_large|honeypot|bonding> [--json]
Env: CG_API_KEY (CoinGecko Pro key), SOLANA_RPC_URL (default public mainnet RPC), JUP_API_KEY (optional; keyless Jupiter lite-api otherwise)
Exit code: 0 allow, 1 warn, 2 block, 3 error.`;

function args(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") o.json = true;
    else if (a === "-h" || a === "--help") o.help = true;
    else if (a === "--no-jupiter") o.noJupiter = true;
    else if (["--usd", "--sol", "--rpc", "--fixture"].includes(a)) o[a.slice(2)] = argv[++i];
    else o._.push(a);
  }
  return o;
}

const ICON = { pass: "✓", info: "·", warn: "!", block: "✗" };
function render(r) {
  const lines = [`${r.verdict.toUpperCase()}  ${r.symbol || ""} ${r.mint}  buy $${r.amount.usd ?? "?"}${r.amount.sol ? ` (${r.amount.sol} SOL)` : ""}`, r.summary_en, r.summary_zh, ""];
  for (const c of r.checks) {
    lines.push(`${ICON[c.level]} ${c.level.padEnd(5)} ${c.id}: ${typeof c.value === "object" ? JSON.stringify(c.value) : c.value}${c.threshold ? `  [${c.threshold}]` : ""}`);
    for (const s of c.sources) lines.push(`        source: ${s}`);
  }
  const imp = r.estimates.price_impact;
  lines.push("", `price $${r.estimates.price_usd ?? "?"}  liquidity $${r.estimates.liquidity_usd ?? "?"}  impact ${imp ? (imp.aggregate_pct ?? imp.price_impact_pct).toFixed(3) + "% (" + imp.method + (imp.fallback_reason ? ", " + imp.fallback_reason : "") + ")" : "?"}`, `as of ${r.as_of}. ${r.disclaimer}`, r.attribution ? `${r.attribution.text}: ${r.attribution.url}` : "");
  return lines.join("\n");
}

async function main() {
  const o = args(process.argv.slice(2));
  if (o.help) { console.log(HELP); return 0; }
  let mint = o._[0], opts = { amount_usd: o.usd ? Number(o.usd) : undefined, amount_sol: o.sol ? Number(o.sol) : undefined, cgKey: process.env.CG_API_KEY, rpcUrl: o.rpc || process.env.SOLANA_RPC_URL,
    jupiter: !o.noJupiter, jupKey: process.env.JUP_API_KEY };
  if (o.fixture) {
    const { installFixture, NOW } = await import("../test/fixtures/scenarios.js");
    const { scenario } = installFixture(o.fixture);
    mint = scenario.mint; opts = { ...opts, amount_usd: opts.amount_usd ?? (opts.amount_sol ? undefined : scenario.amount_usd), cgKey: "fixture", rpcUrl: undefined, now: NOW, jupiter: false };
    if (!o.json) console.error("[fixture mode: synthetic data, no network]");
  } else if (!opts.cgKey) console.error("CG_API_KEY not set: CoinGecko checks will be skipped (reported as warnings).");
  if (!isMint(mint || "")) { console.error("Need a Solana mint address.\n" + HELP); return 3; }
  if (!(opts.amount_usd > 0) && !(opts.amount_sol > 0)) { console.error("Need --usd N or --sol N.\n" + HELP); return 3; }
  const r = await check(mint, opts);
  if (r._status) { console.log(JSON.stringify(r, null, 2)); return 3; }
  console.log(o.json ? JSON.stringify(r, null, 2) : render(r));
  return { allow: 0, warn: 1, block: 2 }[r.verdict];
}
main().then((code) => process.exit(code), (e) => { console.error("error:", e.message); process.exit(3); });
