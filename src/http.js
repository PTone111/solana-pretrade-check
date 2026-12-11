// JSON fetch with a two-layer cache (isolate memory, then an optional Workers-KV-like store), adapted from
// x402-seller-bsc/worker/src/token.js (dexscreener cache). A fresh hit is served directly; a stale hit is only
// used when the live request fails. Every result carries the URL it came from so callers can cite it.
export const CACHE = { fresh_s: 60, stale_s: 900, mem_max: 500 };
const mem = new Map();
export function _clearCache() { mem.clear(); }

async function cacheGet(kv, key) {
  if (mem.has(key)) return mem.get(key);
  if (!kv) return null;
  try { const v = await kv.get(key, "json"); if (v) mem.set(key, v); return v || null; } catch { return null; }
}
async function cachePut(kv, key, value, ttl) {
  if (mem.size >= CACHE.mem_max) mem.delete(mem.keys().next().value);
  mem.set(key, value);
  if (kv) { try { await kv.put(key, JSON.stringify(value), { expirationTtl: ttl }); } catch {} }
}

export class HttpError extends Error {
  constructor(status, url, body) { super(`HTTP ${status} from ${url}`); this.status = status; this.url = url; this.body = body; }
}

// opts: { headers, method, body, fresh_s, stale_s, kv, timeout_ms, retries, now, cacheKey }
// cacheKey lets POST calls (JSON-RPC) be cached; GET calls default to the URL. Secrets must stay in headers, never in url.
export async function getJson(url, opts = {}) {
  const now = opts.now ?? Date.now();
  const fresh = (opts.fresh_s ?? CACHE.fresh_s) * 1000, stale = (opts.stale_s ?? CACHE.stale_s) * 1000;
  const key = "h:" + (opts.cacheKey || url);
  const cached = fresh > 0 ? await cacheGet(opts.kv, key) : null;
  if (cached && now - cached.at < fresh) return { data: cached.data, url, fetched_at: new Date(cached.at).toISOString(), from_cache: true };
  let lastErr;
  for (let attempt = 0; attempt <= (opts.retries ?? 1); attempt++) {
    try {
      const r = await fetch(url, { method: opts.method || "GET", body: opts.body, signal: AbortSignal.timeout(opts.timeout_ms ?? 8000),
        headers: { accept: "application/json", "user-agent": "solana-pretrade-check/0.1", ...(opts.body ? { "content-type": "application/json" } : {}), ...(opts.headers || {}) } });
      let data = null; try { data = await r.json(); } catch {}
      if (!r.ok) {
        lastErr = new HttpError(r.status, url, data);
        if (r.status === 404 || r.status === 400 || r.status === 401 || r.status === 403) break;   // retrying will not help
        continue;
      }
      if (fresh > 0) await cachePut(opts.kv, key, { at: now, data }, Math.ceil(stale / 1000));
      return { data, url, fetched_at: new Date(now).toISOString(), from_cache: false };
    } catch (e) { lastErr = e; }
  }
  if (cached && now - cached.at < stale) return { data: cached.data, url, fetched_at: new Date(cached.at).toISOString(), from_cache: true, stale: true };
  throw lastErr;
}
