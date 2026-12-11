// Offline fixtures: synthetic tokens (fake addresses, fake numbers) shaped like the documented CoinGecko responses and
// a real Solana getAccountInfo answer. Used by unit tests and by `cli.js --fixture <name>`. Nothing here is live data.
import { b58encode, TOKEN_PROGRAM, TOKEN_2022_PROGRAM, DEFAULT_RPC } from "../../src/solana.js";
import { CG_BASE } from "../../src/cg.js";

export const NOW = Date.parse("2026-12-11T00:00:00Z");
const addr = (n) => b58encode(Uint8Array.from({ length: 32 }, (_, i) => (n * 7 + i) % 251 + 1));
const hoursAgo = (h) => new Date(NOW - h * 3600000).toISOString();

// ---- mint account builder (SPL layout + Token-2022 TLV) ----
const le = (n, bytes) => { const out = new Uint8Array(bytes); let v = BigInt(n); for (let i = 0; i < bytes; i++) { out[i] = Number(v & 0xffn); v >>= 8n; } return out; };
const raw = (n) => Uint8Array.from({ length: 32 }, (_, i) => (n * 13 + i) % 251 + 1);
export const authorityAddr = (n) => b58encode(raw(n));
export function buildMint({ mintAuth = null, freezeAuth = null, supply = 1000000000000000n, decimals = 6, extensions = [] } = {}) {
  const base = new Uint8Array(82);
  if (mintAuth !== null) { base.set(le(1, 4), 0); base.set(raw(mintAuth), 4); }
  base.set(le(supply, 8), 36); base[44] = decimals; base[45] = 1;
  if (freezeAuth !== null) { base.set(le(1, 4), 46); base.set(raw(freezeAuth), 50); }
  if (!extensions.length) return base;
  const parts = [base, new Uint8Array(165 - 82), Uint8Array.of(1)];
  for (const { type, value } of extensions) parts.push(le(type, 2), le(value.length, 2), value);
  const total = parts.reduce((s, p) => s + p.length, 0); const out = new Uint8Array(total); let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
const cat = (...a) => { const out = new Uint8Array(a.reduce((s, x) => s + x.length, 0)); let o = 0; for (const x of a) { out.set(x, o); o += x.length; } return out; };
export const ext = {
  transferFee: (bps, authority = 9) => ({ type: 1, value: cat(authority === null ? new Uint8Array(32) : raw(authority), new Uint8Array(32), le(0, 8), le(0, 8), le(10n ** 12n, 8), le(bps, 2), le(800, 8), le(10n ** 12n, 8), le(bps, 2)) }),
  permanentDelegate: (n = 10) => ({ type: 12, value: raw(n) }),
  transferHook: (n = 11) => ({ type: 14, value: cat(raw(n), raw(n + 1)) }),
  defaultFrozen: () => ({ type: 6, value: Uint8Array.of(2) }),
  nonTransferable: () => ({ type: 9, value: new Uint8Array(0) }),
  pausable: (paused) => ({ type: 26, value: cat(raw(12), Uint8Array.of(paused ? 1 : 0)) }),
  metadataPointer: () => ({ type: 18, value: cat(raw(13), raw(14)) }),
};
const b64 = (u8) => btoa(String.fromCharCode(...u8));

function info(mint, o) {
  return { data: { id: `solana_${mint}`, type: "token", attributes: { address: mint, name: o.name, symbol: o.symbol, decimals: 6, coingecko_coin_id: o.coin_id ?? null, gt_score: o.gt_score ?? 50, gt_verified: o.verified ?? false,
    holders: { count: o.holders ?? 5000, distribution_percentage: { top_10: String(o.top10), "11_20": "5.0", "21_40": "6.0", rest: String(100 - o.top10 - 11) }, last_updated: "2026-12-10T00:00:00Z" },
    mint_authority: o.cg_mint ?? "no", freeze_authority: o.cg_freeze ?? "no", is_honeypot: o.honeypot ?? "no", is_nsfw: false,
    developer_address: o.dev === undefined ? null : addr(99), developer_holding_percentage: o.dev === undefined ? null : String(o.dev),
    ...(o.launchpad ? { launchpad_details: o.launchpad } : {}) } } };
}
function pools(mint, list) {
  return { data: list.map((p, i) => ({ id: `solana_pool${i}`, type: "pool", attributes: { address: addr(200 + i), name: `X / SOL ${i}`, reserve_in_usd: String(p.reserve), token_price_usd: String(p.price), base_token_price_usd: String(p.price),
    pool_created_at: hoursAgo(p.age_h), volume_usd: { h24: String(p.reserve / 4) }, price_change_percentage: { h24: "1.2" }, community_sus_report: p.sus ?? 0 },
    relationships: { base_token: { data: { id: `solana_${mint}`, type: "token" } }, quote_token: { data: { id: "solana_So11111111111111111111111111111111111111112", type: "token" } }, dex: { data: { id: "raydium", type: "dex" } } } })),
    included: [{ id: "raydium", type: "dex", attributes: { name: "Raydium" } }] };
}
const price = (mint, p, reserve, sol = 150) => ({ data: { id: "x", type: "simple_token_price", attributes: {
  token_prices: { [mint]: String(p), So11111111111111111111111111111111111111112: String(sol) }, total_reserve_in_usd: { [mint]: String(reserve) } } } });

export const SCENARIOS = {
  safe: { mint: addr(1), amount_usd: 100, expect: "allow", program: TOKEN_PROGRAM, account: buildMint(),
    cg: { name: "Safe Fixture", symbol: "SAFE", top10: 25, dev: 1, verified: true, coin_id: "safe-fixture" }, pools: [{ reserve: 3000000, price: 1.0, age_h: 5000 }, { reserve: 1000000, price: 1.001, age_h: 3000 }] },
  rug: { mint: addr(2), amount_usd: 500, expect: "block", program: TOKEN_PROGRAM, account: buildMint({ mintAuth: 1, freezeAuth: 2 }),
    cg: { name: "Rug Fixture", symbol: "RUG", top10: 85, dev: 40, honeypot: "unknown", cg_mint: "no", cg_freeze: "yes" }, pools: [{ reserve: 20000, price: 0.0001, age_h: 3, sus: 2 }] },
  token2022: { mint: addr(3), amount_usd: 100, expect: "block", program: TOKEN_2022_PROGRAM,
    account: buildMint({ extensions: [ext.transferFee(300), ext.permanentDelegate(), ext.transferHook(), ext.metadataPointer()] }),
    cg: { name: "T22 Fixture", symbol: "T22", top10: 30, dev: 2 }, pools: [{ reserve: 200000, price: 0.5, age_h: 500 }] },
  stablecoin: { mint: addr(4), amount_usd: 1000, expect: "warn", program: TOKEN_PROGRAM, account: buildMint({ mintAuth: 3, freezeAuth: 4 }),
    cg: { name: "Stable Fixture", symbol: "STBL", top10: 60, verified: true, coin_id: "stable-fixture", cg_mint: "yes", cg_freeze: "yes" }, pools: [{ reserve: 40000000, price: 1.0, age_h: 20000 }, { reserve: 10000000, price: 1.0, age_h: 20000 }] },
  thin_small: { mint: addr(5), amount_usd: 200, expect: "allow", program: TOKEN_PROGRAM, account: buildMint(),
    cg: { name: "Thin Fixture", symbol: "THIN", top10: 30, dev: 3 }, pools: [{ reserve: 60000, price: 0.02, age_h: 400 }] },
  thin_large: { mint: addr(5), amount_usd: 5000, expect: "block", program: TOKEN_PROGRAM, account: buildMint(),
    cg: { name: "Thin Fixture", symbol: "THIN", top10: 30, dev: 3 }, pools: [{ reserve: 60000, price: 0.02, age_h: 400 }] },
  honeypot: { mint: addr(6), amount_usd: 50, expect: "block", program: TOKEN_PROGRAM, account: buildMint(),
    cg: { name: "Honey Fixture", symbol: "HNY", top10: 30, dev: 1, honeypot: true }, pools: [{ reserve: 500000, price: 0.3, age_h: 300 }] },
  bonding: { mint: addr(7), amount_usd: 20, expect: "warn", program: TOKEN_PROGRAM, account: buildMint(),
    cg: { name: "Curve Fixture", symbol: "CRV", top10: 35, dev: 5, launchpad: { graduation_percentage: 40, completed: false, completed_at: null, migrated_destination_pool_address: null } }, pools: [{ reserve: 80000, price: 0.00002, age_h: 2 }] },
};

// Install a fetch that answers only the URLs this scenario needs. Anything else throws, so tests prove we call nothing live.
export function installFixture(name, { failCg = false, failRpc = false } = {}) {
  const s = SCENARIOS[name]; if (!s) throw new Error("unknown fixture " + name);
  const calls = [];
  globalThis.fetch = async (url, opt = {}) => {
    const u = String(url); calls.push({ url: u, headers: opt.headers || {}, body: opt.body });
    if (u.startsWith(CG_BASE)) {
      if (failCg) return Response.json({ error: "down" }, { status: 503 });
      if (u.endsWith(`/tokens/${s.mint}/info`)) return Response.json(info(s.mint, s.cg));
      if (u.includes(`/tokens/${s.mint}/pools`)) return Response.json(pools(s.mint, s.pools));
      if (u.includes(`/token_price/${s.mint}`)) return Response.json(price(s.mint, s.pools[0].price, s.pools.reduce((a, p) => a + p.reserve, 0)));
      return Response.json({ errors: [{ status: "404" }] }, { status: 404 });
    }
    if (u === DEFAULT_RPC) {
      if (failRpc) throw new Error("rpc down");
      const body = JSON.parse(opt.body);
      if (body.method !== "getAccountInfo") throw new Error("unexpected rpc " + body.method);
      if (body.params[0] !== s.mint) return Response.json({ jsonrpc: "2.0", id: 1, result: { context: { slot: 400000000 }, value: null } });
      return Response.json({ jsonrpc: "2.0", id: 1, result: { context: { slot: 400000000 }, value: { data: [b64(s.account), "base64"], executable: false, lamports: 1461600, owner: s.program, rentEpoch: 0, space: s.account.length } } });
    }
    throw new Error("unexpected fetch " + u);
  };
  return { scenario: s, calls };
}
