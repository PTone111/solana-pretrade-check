// HTTP + MCP + OpenAPI wrapper (Cloudflare Workers style fetch handler; also runs on Node for tests and local use).
// Payment plumbing copied from x402-seller-bsc/worker/src/index.js (x402 v2 exact): validate input -> 402 challenge ->
// facilitator /verify -> compute -> /settle -> 200. Never charge for a result we failed to compute.
// With no PAYTO_* configured the paid route runs free (local demo / judging mode).
// UNVERIFIED: Solana exact-scheme details (extra.feePayer from the facilitator) have not been tested end to end.
import { check, ATTRIBUTION } from "./check.js";
import { isMint } from "./solana.js";

const PRODUCT = "Solana Pre-Trade Check: allow / warn / block before an agent buys a token";
const POSITIONING = "Open-source pre-trade safety gate for Solana trading agents. Free during beta.";
const SOURCE = "https://github.com/PTone111/solana-pretrade-check";
// Pricing: free beta. Nothing is charged unless a PAYTO_* address is configured (none is), so the live price is 0
// and /openapi.json reports x-price-usd 0. micro/usd below are only used if x402 billing is switched on (devnet tests).
// Planned post-beta price: $0.005 per call (not active).
const ROUTE = {
  path: "/v1/pretrade-check", micro: 10000, usd: 0.01, name: "Solana Pre-Trade Check",
  tags: ["solana token check", "pre-trade check", "rug pull risk", "mint freeze authority", "price impact"],
  desc: "Call BEFORE buying a Solana token. Pass ?mint=<token mint>&amount_usd=100 (or amount_sol=1). Returns verdict allow/warn/block for that buy size with every reason, its threshold and its source URL: mint and freeze authority (read on-chain and cross-checked with CoinGecko), Token-2022 extensions (permanent delegate, transfer fee, transfer hook, default frozen, pausable, non-transferable), CoinGecko honeypot flag, top-10 holder concentration, developer holding, pool liquidity, price impact for this buy size measured from two Jupiter quotes (buy size vs a $1 / 0.01 SOL reference; pool-liquidity estimate only if Jupiter is unavailable), Jupiter route availability, token age. Read-only, not financial advice; you are not charged if data is unavailable.",
  params: { mint: ["Token mint address (base58)", "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN"], amount_usd: ["Buy size in USD (give this or amount_sol)", "100"], amount_sol: ["Optional: buy size in SOL instead of USD", "1"] },
};
const EXAMPLE = { mint: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", verdict: "allow", amount: { usd: 100 },
  checks: [{ id: "mint_authority", level: "pass", value: "revoked", threshold: "must be revoked", sources: ["https://api.mainnet-beta.solana.com getAccountInfo(...)"] }],
  estimates: { liquidity_usd: 5000000, price_impact: { method: "pool_liquidity_estimate", aggregate_pct: 0.004 } } };

const SOLANA_MAINNET = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const USDC_SOL = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
// Solana devnet (test money only). CAIP-2 id, devnet USDC mint and PayAI's devnet fee payer were read from
// GET https://facilitator.payai.network/supported on 2026-12-11 (kind x402Version 2, scheme exact).
// The fee payer default applies only to the default PayAI facilitator; another facilitator needs SVM_FEE_PAYER_DEVNET.
export const SOLANA_DEVNET = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
export const USDC_SOL_DEVNET = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
const PAYAI = "https://facilitator.payai.network";
const PAYAI_DEVNET_FEE_PAYER = "2wKupLR9q6wXYppw8Gr2NvWxKBUqm4PPJKkQfoxHDBg4";
const facilitator = (env) => (env.FACILITATOR || PAYAI).replace(/\/$/, "");
// Receiving addresses are configuration only (PAYTO_*). This code never creates, holds or signs with a wallet.
// A Solana option is offered only when payTo and fee payer are valid base58 32-byte addresses.
export function options(env) {
  const o = [];
  if (isMint(env.PAYTO_SOLANA || "") && isMint(env.SVM_FEE_PAYER || "")) o.push({ network: SOLANA_MAINNET, asset: USDC_SOL, decimals: 6, payTo: env.PAYTO_SOLANA, extra: { feePayer: env.SVM_FEE_PAYER } });
  const devFee = env.SVM_FEE_PAYER_DEVNET || (facilitator(env) === PAYAI ? PAYAI_DEVNET_FEE_PAYER : "");
  if (isMint(env.PAYTO_SOLANA_DEVNET || "") && isMint(devFee)) o.push({ network: SOLANA_DEVNET, asset: USDC_SOL_DEVNET, decimals: 6, payTo: env.PAYTO_SOLANA_DEVNET, extra: { feePayer: devFee }, testnet: true });
  if (env.PAYTO_BASE) o.push({ network: "eip155:8453", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", decimals: 6, payTo: env.PAYTO_BASE, extra: { name: "USD Coin", version: "2" } });
  return o;
}
export const atomic = (route, opt) => ((BigInt(route.micro) * 10n ** BigInt(opt.decimals)) / 1000000n).toString();

const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const b64 = (o) => btoa(unescape(encodeURIComponent(JSON.stringify(o))));
function decodePayment(h) {
  for (const f of [(s) => atob(s), (s) => s]) { try { return JSON.parse(f(h)); } catch {} }
  return null;
}
const requirements = (route, opt) => ({ scheme: "exact", network: opt.network, amount: atomic(route, opt), asset: opt.asset, payTo: opt.payTo, maxTimeoutSeconds: 300, extra: opt.extra });
function paymentRequired(env, url, route, error) {
  const c = new URL(url);
  const pr = { x402Version: 2, resource: { url: c.origin + c.pathname, description: route.desc, mimeType: "application/json", serviceName: route.name, tags: route.tags },
    accepts: options(env).map((o) => requirements(route, o)) };
  if (error) pr.error = error;
  return pr;
}
function challenge(env, url, route, error) { const pr = paymentRequired(env, url, route, error); return json(pr, 402, { "PAYMENT-REQUIRED": b64(pr) }); }
async function postJson(url, body) {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", "user-agent": "solana-pretrade-check/0.1" }, body: JSON.stringify(body), signal: AbortSignal.timeout(20000) });
  let j = {}; try { j = await r.json(); } catch {}
  return { status: r.status, body: j };
}
const pick = (o, k) => (k in o ? o[k] : (o.data || {})[k]);

export async function paid(request, env, route, compute) {
  const run = async () => {
    try { const r = await compute(); if (r && r._status) { const { _status, ...rest } = r; return { res: json(rest, _status) }; } return { result: r }; }
    catch (e) { return { res: json({ error: "upstream_unavailable", detail: String(e.message || e).slice(0, 160), charged: false }, 502) }; }
  };
  const opts = options(env);
  if (!opts.length) { const o = await run(); return o.res || json({ ...o.result, payment: "free (no payTo configured)" }); }
  const url = request.url, sig = request.headers.get("PAYMENT-SIGNATURE");
  if (!sig) return challenge(env, url, route);
  const payload = decodePayment(sig);
  if (!payload) return challenge(env, url, route, "invalid_payload");
  const opt = opts.find((o) => o.network === (payload.accepted && payload.accepted.network));
  if (!opt) return challenge(env, url, route, "unsupported_network");
  payload.resource = paymentRequired(env, url, route).resource;
  const fac = facilitator(env);
  const body = { x402Version: 2, paymentPayload: payload, paymentRequirements: requirements(route, opt) };
  let v; try { v = await postJson(fac + "/verify", body); } catch { return json({ error: "facilitator_unavailable" }, 503); }
  if (v.status !== 200 || !pick(v.body, "isValid")) return challenge(env, url, route, "verify_failed");
  const o = await run(); if (o.res) return o.res;
  let s; try { s = await postJson(fac + "/settle", body); } catch { return json({ error: "facilitator_unavailable", charged: false }, 503); }
  if (s.status !== 200 || !pick(s.body, "success")) return challenge(env, url, route, "settle_failed");
  return json(o.result, 200, { "PAYMENT-RESPONSE": b64(s.body) });
}

export function parseQuery(sp) {
  const mint = sp.get("mint"), usd = sp.get("amount_usd"), sol = sp.get("amount_sol");
  const fix = [];
  if (!isMint(mint || "")) fix.push("mint: Solana token mint address (base58, 32 bytes)");
  const u = usd === null ? null : Number(usd), s = sol === null ? null : Number(sol);
  if (u === null && s === null) fix.push("amount_usd or amount_sol is required");
  if (u !== null && !(u > 0 && u <= 10000000)) fix.push("amount_usd: number > 0 and <= 10000000");
  if (s !== null && !(s > 0 && s <= 100000)) fix.push("amount_sol: number > 0 and <= 100000");
  return fix.length ? { error: "invalid_input", fix } : { mint, amount_usd: u, amount_sol: u ? null : s };
}

// Live price: 0 while no payTo is configured (free beta), else the configured x402 price.
const livePrice = (env) => (options(env).length ? ROUTE.usd : 0);

function openapi(origin, env) {
  const parameters = Object.entries(ROUTE.params).map(([k, [d, ex]]) => ({ name: k, in: "query", required: k === "mint", description: d, schema: { type: "string" }, example: ex }));
  return { openapi: "3.1.0", info: { title: PRODUCT, version: "0.1.0", description: POSITIONING + " Read-only. Not financial advice.", "x-source": SOURCE }, servers: [{ url: origin }],
    paths: { [ROUTE.path]: { get: { operationId: "pretradeCheck", summary: ROUTE.name, description: ROUTE.desc, parameters, "x-price-usd": livePrice(env), "x-pricing": options(env).length ? "x402 v2 exact" : "free beta", "x-payment": "x402 v2 exact when payTo is configured",
      responses: { 200: { description: "Verdict", content: { "application/json": { example: EXAMPLE } } }, 400: { description: "Invalid input (not charged)" }, 402: { description: "Payment required (x402 v2)" }, 404: { description: "Mint not found (not charged)" }, 502: { description: "Upstream unavailable (not charged)" } } } } } };
}

const TOOL = { name: "solana_pretrade_check", description: ROUTE.desc.replace(/\s*Pass \?[^.]*\)\./, "") + " Arguments are described in inputSchema.",
  inputSchema: { type: "object", properties: { mint: { type: "string", description: ROUTE.params.mint[0] }, amount_usd: { type: "number", description: ROUTE.params.amount_usd[0] }, amount_sol: { type: "number", description: ROUTE.params.amount_sol[0] } }, required: ["mint"] },
  annotations: { readOnlyHint: true, openWorldHint: true } };

async function mcp(request, env, deps) {
  if (request.method !== "POST") return json({ error: "use POST with JSON-RPC (MCP streamable HTTP)" }, 405, { allow: "POST" });
  let msg; try { msg = await request.json(); } catch { return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }, 400); }
  if (Array.isArray(msg)) return json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "batches not supported" } }, 400);
  const id = msg.id ?? null; const ok = (result) => json({ jsonrpc: "2.0", id, result }); const err = (code, message) => json({ jsonrpc: "2.0", id, error: { code, message } });
  if (msg.id === undefined) return new Response(null, { status: 202 });
  if (msg.method === "initialize") return ok({ protocolVersion: (msg.params && msg.params.protocolVersion) || "2025-06-18", capabilities: { tools: { listChanged: false } }, serverInfo: { name: "solana-pretrade-check", title: PRODUCT, version: "0.1.0" },
    instructions: "Call solana_pretrade_check before buying any Solana token and follow the verdict: block = do not buy, warn = ask the user or reduce size, allow = proceed. If the tool returns an x402 PaymentRequired object, sign one accepts[] option and call again with params._meta['x402/payment']." });
  if (msg.method === "ping") return ok({});
  if (msg.method === "tools/list") return ok({ tools: [TOOL] });
  if (msg.method !== "tools/call") return err(-32601, "method not found");
  if (!msg.params || msg.params.name !== TOOL.name) return err(-32602, "unknown tool: " + (msg.params && msg.params.name));
  const u = new URL(ROUTE.path, request.url);
  for (const [k, v] of Object.entries(msg.params.arguments || {})) if (v !== null && v !== undefined) u.searchParams.set(k, String(v));
  const headers = { "cf-connecting-ip": clientIp(request) }; const pay = msg.params._meta && msg.params._meta["x402/payment"];
  if (pay) headers["PAYMENT-SIGNATURE"] = typeof pay === "string" ? pay : b64(pay);
  const inner = await route(new Request(u, { headers }), env, deps);
  const body = await inner.json().catch(() => ({}));
  const res = { content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: body };
  if (inner.status !== 200) res.isError = true;
  const pr = inner.headers.get("PAYMENT-RESPONSE"); if (pr) res._meta = { "x402/payment-response": decodePayment(pr) };
  return ok(res);
}

// Free-mode guard: a public free endpoint spends the operator's CoinGecko quota, so results are cached per
// (mint, amount) and fresh computations are rate-limited per client IP plus a global cap.
// Layers: isolate memory, then counters in the Cloudflare edge cache (shared per location), then the Workers
// Rate Limiting bindings RATE_LIMITER / GLOBAL_LIMITER from wrangler.toml. Best effort per location, not an
// exact global quota. Results are cached in memory and in caches.default.
const GUARD = { results: new Map(), hits: new Map(), global: [] };
export function _resetGuard() { GUARD.results.clear(); GUARD.hits.clear(); GUARD.global.length = 0; }
const num = (v, d) => (Number(v) > 0 ? Number(v) : d);
function limits(env) {
  return { cache_s: num(env.RESULT_CACHE_S, 300), per_ip: num(env.RATE_PER_IP_PER_MIN, 10), global: num(env.RATE_GLOBAL_PER_MIN, 120) };
}
function cachedResult(key, ttl, now) {
  const c = GUARD.results.get(key);
  if (!c) return null;
  if (now - c.at > ttl * 1000) { GUARD.results.delete(key); return null; }
  return c;
}
function storeResult(key, body, now) {
  if (GUARD.results.size >= 1000) GUARD.results.delete(GUARD.results.keys().next().value);
  GUARD.results.set(key, { at: now, body });
}
// Sliding one-minute window. Returns seconds to wait, or 0 if allowed (and records the hit).
function rateLimit(ip, lim, now) {
  const win = 60000, keep = (a) => a.filter((t) => now - t < win);
  const mine = keep(GUARD.hits.get(ip) || []); GUARD.global = keep(GUARD.global);
  const full = mine.length >= lim.per_ip ? mine : GUARD.global.length >= lim.global ? GUARD.global : null;
  if (full) { GUARD.hits.set(ip, mine); return Math.max(1, Math.ceil((win - (now - full[0])) / 1000)); }
  mine.push(now); GUARD.global.push(now); GUARD.hits.set(ip, mine);
  if (GUARD.hits.size > 5000) for (const [k, v] of GUARD.hits) if (!keep(v).length) GUARD.hits.delete(k);
  return 0;
}
const edgeCache = () => (typeof caches !== "undefined" && caches.default ? caches.default : null);
const cacheReq = (key) => new Request("https://result-cache.internal/v1/" + encodeURIComponent(key));
async function getCached(key, lim, now) {
  const mem = cachedResult(key, lim.cache_s, now); if (mem) return mem;
  const edge = edgeCache(); if (!edge) return null;
  try { const r = await edge.match(cacheReq(key)); if (!r) return null; const c = await r.json(); return now - c.at <= lim.cache_s * 1000 ? c : null; } catch { return null; }
}
async function putCached(key, body, lim, now) {
  storeResult(key, body, now);
  const edge = edgeCache(); if (!edge) return;
  try { await edge.put(cacheReq(key), new Response(JSON.stringify({ at: now, body }), { headers: { "content-type": "application/json", "cache-control": `max-age=${lim.cache_s}` } })); } catch {}
}
// Fixed one-minute window counter kept in the location's edge cache (read, +1, write). Not atomic, so a
// parallel burst can slip a few extra calls through, but sequential scripted calls are caught. The Workers
// Rate Limiting binding was measured on 2026-12-11 to let 13/13 sequential calls through at limit 10
// (eventually consistent), so it is only an extra layer.
async function edgeCount(edge, name, now) {
  const win = Math.floor(now / 60000), req = cacheReq(`rl:${name}:${win}`);
  let n = 0; try { const r = await edge.match(req); if (r) n = Number(await r.text()) || 0; } catch {}
  n += 1;
  try { await edge.put(req, new Response(String(n), { headers: { "cache-control": "max-age=120" } })); } catch {}
  return { n, wait: Math.max(1, Math.ceil(((win + 1) * 60000 - now) / 1000)) };
}
async function limited(env, ip, lim, now) {
  const mem = rateLimit(ip, lim, now); if (mem) return mem;
  const edge = edgeCache();
  if (edge) {
    const a = await edgeCount(edge, "ip:" + ip, now); if (a.n > lim.per_ip) return a.wait;
    const g = await edgeCount(edge, "all", now); if (g.n > lim.global) return g.wait;
  }
  try {
    if (env.RATE_LIMITER && !(await env.RATE_LIMITER.limit({ key: "ip:" + ip })).success) return 60;
    if (env.GLOBAL_LIMITER && !(await env.GLOBAL_LIMITER.limit({ key: "all" })).success) return 60;
  } catch {}
  return 0;
}
const clientIp = (request) => request.headers.get("cf-connecting-ip") || request.headers.get("x-forwarded-for")?.split(",")[0].trim() || "unknown";

// deps.check lets tests and the CLI fixture mode swap the data layer.
export async function route(request, env, deps = {}) {
  const u = new URL(request.url);
  if (u.pathname === "/mcp") return mcp(request, env, deps);
  if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);
  if (u.pathname === "/") return json({ service: "solana-pretrade-check", product: PRODUCT, positioning: POSITIONING, pricing: options(env).length ? "x402 pay per call" : "free beta", source: SOURCE, endpoints: [{ path: ROUTE.path, price_usd: livePrice(env), description: ROUTE.desc }], openapi: "/openapi.json", mcp: "/mcp",
    pay_with: options(env).map((o) => `${o.network} ${o.asset}${o.testnet ? " (devnet test USDC, no real value)" : ""}`), terms: "Experimental, unaudited, read-only. Not financial advice. Not charged if a result cannot be computed.", attribution: ATTRIBUTION,
    ...(options(env).length ? {} : { free_demo: { result_cache_s: limits(env).cache_s, new_checks_per_ip_per_min: limits(env).per_ip } }) });
  if (u.pathname === "/health") return json({ ok: true });
  if (u.pathname === "/openapi.json") return json(openapi(u.origin, env));
  if (u.pathname !== ROUTE.path) return json({ error: "not_found" }, 404);
  const sig = request.headers.get("PAYMENT-SIGNATURE");
  if (u.searchParams.get("mint") === null && !sig && options(env).length) return challenge(env, request.url, ROUTE);
  const q = parseQuery(u.searchParams);
  if (q.error) return json(q, 400);
  const run = deps.check || check;
  const compute = () => paid(request, env, ROUTE, () => run(q.mint, { amount_usd: q.amount_usd, amount_sol: q.amount_sol, cgKey: env.CG_API_KEY, rpcUrl: env.SOLANA_RPC_URL, kv: env.CACHE,
    jupiter: env.JUPITER !== "off", jupKey: env.JUP_API_KEY }));
  if (options(env).length) return compute();   // paid mode: x402 already protects the upstream quota
  const lim = limits(env), now = deps.now ? deps.now() : Date.now();
  const key = `${q.mint}|${q.amount_usd ?? ""}|${q.amount_sol ?? ""}`;
  const hit = await getCached(key, lim, now);
  if (hit) return json({ ...hit.body, cache: { hit: true, age_s: Math.floor((now - hit.at) / 1000), ttl_s: lim.cache_s } });
  const wait = await limited(env, clientIp(request), lim, now);
  if (wait) return json({ error: "rate_limited", detail: `free demo: at most ${lim.per_ip} new checks per minute per IP (cached results are not counted)`, retry_after_s: wait, charged: false }, 429, { "retry-after": String(wait) });
  const res = await compute();
  if (res.status !== 200) return res;
  const body = await res.json();
  await putCached(key, body, lim, now);
  return json({ ...body, cache: { hit: false, ttl_s: lim.cache_s } });
}

export default { fetch: (request, env) => route(request, env).catch((e) => json({ error: "internal_error", detail: String(e.message || e).slice(0, 120), charged: false }, 500)) };
