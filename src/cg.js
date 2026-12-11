// CoinGecko Pro on-chain (GeckoTerminal) API for Solana tokens. Key from CG_API_KEY, sent only in the
// x-cg-pro-api-key header, so every source URL we record is safe to show to the caller.
// Field names follow docs.coingecko.com (token-info-contract-address, top-pools-contract-address, onchain-simple-price),
// read 2026-12-11, calibrated against live responses for 8 tokens the same day (see test/fixtures/live/).
import { getJson } from "./http.js";

export const CG_BASE = "https://pro-api.coingecko.com/api/v3/onchain";
export const NETWORK = "solana";
export const WSOL = "So11111111111111111111111111111111111111112";
export const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const USDT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
// Liquidity only counts pools paired against these. Live data 2026-12-11: USDC's and SOL's pool lists are topped by
// spam pairs ("Stellar / USDC", "MONERO / SOL") reporting $0.8–9.8B reserves priced off a fake counterpart.
export const TRUSTED_QUOTES = new Set([WSOL, USDC, USDT]);

export function cgKey(env = globalThis.process ? process.env : {}) {
  const k = env.CG_API_KEY;
  if (!k) throw new Error("CG_API_KEY is not set");
  return k;
}
const cg = (path, key, opts) => getJson(CG_BASE + path, { ...opts, headers: { "x-cg-pro-api-key": key } });

export const urls = {
  info: (mint) => `${CG_BASE}/networks/${NETWORK}/tokens/${mint}/info`,
  pools: (mint) => `${CG_BASE}/networks/${NETWORK}/tokens/${mint}/pools?include=dex,base_token,quote_token`,
  price: (mints) => `${CG_BASE}/simple/networks/${NETWORK}/token_price/${mints.join(",")}?include_total_reserve_in_usd=true&include_24hr_vol=true&include_market_cap=true`,
};

const num = (v) => (v === null || v === undefined || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : null);
// mint_authority / freeze_authority: live values are "yes", "no" or null (null seen for PYUSD, a Token-2022 mint).
// "no" = revoked; null/missing = unknown; "yes" (or an address) = still active. CoinGecko gives no address: RPC does.
export function authority(v) {
  if (v === null || v === undefined || v === "") return { active: null, raw: v ?? null };
  const s = String(v).trim();
  if (/^(no|none|false|revoked|null)$/i.test(s)) return { active: false, raw: s };
  return { active: true, address: /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s) ? s : null, raw: s };
}
// is_honeypot is documented as boolean or string; every Solana token sampled 2026-12-11 returned "unknown".
export function honeypot(v) {
  if (v === true || /^(yes|true)$/i.test(String(v))) return true;
  if (v === false || /^(no|false)$/i.test(String(v))) return false;
  return null;
}

export function parseInfo(json, url) {
  const a = (json && json.data && json.data.attributes) || {};
  const d = (a.holders && a.holders.distribution_percentage) || {};
  return {
    source: url,
    name: a.name ?? null, symbol: a.symbol ?? null, decimals: a.decimals ?? null,
    coingecko_coin_id: a.coingecko_coin_id ?? null, gt_verified: a.gt_verified ?? null, gt_score: num(a.gt_score),
    mint_authority: authority(a.mint_authority), freeze_authority: authority(a.freeze_authority),
    is_honeypot: honeypot(a.is_honeypot), is_honeypot_raw: a.is_honeypot ?? null,
    holders_count: a.holders ? num(a.holders.count) : null,
    // Solana buckets: top_10, 11_20, 21_40, rest. Percent of total supply, includes CEX, treasury and pool wallets.
    top10_pct: num(d.top_10), top20_pct: d.top_10 != null && d["11_20"] != null ? num(d.top_10) + num(d["11_20"]) : null,
    holders_updated: a.holders ? a.holders.last_updated ?? null : null,
    developer_address: a.developer_address ?? null, developer_holding_pct: num(a.developer_holding_percentage),
    launchpad: a.launchpad_details ? { completed: !!a.launchpad_details.completed, graduation_pct: num(a.launchpad_details.graduation_percentage) } : null,
  };
}

export function parsePools(json, url, mint) {
  const included = new Map(((json && json.included) || []).map((x) => [x.id, x.attributes || {}]));
  const tokenId = `${NETWORK}_${mint}`;
  return ((json && json.data) || []).map((p) => {
    const a = p.attributes || {}, rel = p.relationships || {};
    const baseId = rel.base_token && rel.base_token.data && rel.base_token.data.id;
    const quoteId = rel.quote_token && rel.quote_token.data && rel.quote_token.data.id;
    const dexId = rel.dex && rel.dex.data && rel.dex.data.id;
    const side = baseId === tokenId ? "base" : quoteId === tokenId ? "quote" : "unknown";
    const otherId = side === "base" ? quoteId : side === "quote" ? baseId : null;
    const counterpart = otherId ? otherId.replace(/^solana_/, "") : null;
    return {
      address: a.address, name: a.name ?? null, dex: dexId ? (included.get(dexId) || {}).name || dexId : null, dex_id: dexId || null,
      token_side: side, counterpart, counterpart_trusted: counterpart !== null && TRUSTED_QUOTES.has(counterpart),
      fdv_usd: num(a.fdv_usd), market_cap_usd: num(a.market_cap_usd),
      reserve_usd: num(a.reserve_in_usd),
      token_price_usd: num(a.token_price_usd ?? (side === "quote" ? a.quote_token_price_usd : a.base_token_price_usd)),
      created_at: a.pool_created_at ?? null,
      volume_h24_usd: a.volume_usd ? num(a.volume_usd.h24) : null,
      price_change_h24_pct: a.price_change_percentage ? num(a.price_change_percentage.h24) : null,
      community_sus_report: a.community_sus_report ?? null,
      source: url,
    };
  });
}

export function parsePrice(json, url, mint) {
  const a = (json && json.data && json.data.attributes) || {};
  const pick = (m) => { if (!m) return null; const k = Object.keys(m).find((x) => x === mint || x.toLowerCase() === mint.toLowerCase()); return k ? num(m[k]) : null; };
  return { price_usd: pick(a.token_prices), total_reserve_usd: pick(a.total_reserve_in_usd), h24_volume_usd: pick(a.h24_volume_usd), market_cap_usd: pick(a.market_cap_usd), source: url };
}

// One snapshot: token info, pools and price (plus SOL price when the buy size is given in SOL). 3 API calls.
// Each part fails independently; the checker reports a missing part instead of guessing.
export async function cgSnapshot(mint, { key, kv, now, withSol = false } = {}) {
  const priceMints = withSol && mint !== WSOL ? [mint, WSOL] : [mint];
  const o = { kv, now, fresh_s: 60 };
  const [info, pools, price] = await Promise.allSettled([
    cg(urls.info(mint).slice(CG_BASE.length), key, o),
    cg(urls.pools(mint).slice(CG_BASE.length), key, o),
    cg(urls.price(priceMints).slice(CG_BASE.length), key, { ...o, fresh_s: 30 }),
  ]);
  const err = (r) => ({ error: String((r.reason && r.reason.message) || r.reason).slice(0, 160), status: r.reason && r.reason.status });
  const out = {
    info: info.status === "fulfilled" ? parseInfo(info.value.data, info.value.url) : err(info),
    pools: pools.status === "fulfilled" ? parsePools(pools.value.data, pools.value.url, mint) : err(pools),
    price: price.status === "fulfilled" ? parsePrice(price.value.data, price.value.url, mint) : err(price),
  };
  if (withSol) out.sol_price = price.status === "fulfilled" ? { ...parsePrice(price.value.data, price.value.url, WSOL) } : err(price);
  out.fetched_at = [info, pools, price].filter((r) => r.status === "fulfilled").map((r) => r.value.fetched_at).sort()[0] || null;
  return out;
}
