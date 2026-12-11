// Read-only Solana RPC: fetch the mint account and decode mint/freeze authority, supply and Token-2022 extensions.
// No dependency: the SPL mint layout is fixed (82 bytes) and Token-2022 extensions are TLV after byte 166, so we
// decode them directly instead of pulling in @solana/web3.js. Only getAccountInfo is called; nothing is signed or sent.
import { getJson } from "./http.js";

export const DEFAULT_RPC = "https://api.mainnet-beta.solana.com";
export const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
export const MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function b58encode(bytes) {
  let n = 0n; for (const b of bytes) n = n * 256n + BigInt(b);
  let s = ""; while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  for (const b of bytes) { if (b !== 0) break; s = "1" + s; }
  return s;
}
export function b58decode(str) {
  let n = 0n; for (const c of str) { const i = B58.indexOf(c); if (i < 0) throw new Error("bad base58"); n = n * 58n + BigInt(i); }
  const out = []; while (n > 0n) { out.unshift(Number(n % 256n)); n /= 256n; }
  for (const c of str) { if (c !== "1") break; out.unshift(0); }
  return Uint8Array.from(out);
}
export const isMint = (s) => { if (!MINT_RE.test(s || "")) return false; try { return b58decode(s).length === 32; } catch { return false; } };

const u16 = (b, o) => b[o] | (b[o + 1] << 8);
const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16)) + b[o + 3] * 2 ** 24;
const u64 = (b, o) => { let v = 0n; for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(b[o + i]); return v; };
const key = (b, o) => b58encode(b.subarray(o, o + 32));
const optKey = (b, o) => { const k = b.subarray(o, o + 32); return k.every((x) => x === 0) ? null : b58encode(k); };   // OptionalNonZeroPubkey

// Token-2022 extension type ids (spl-token-2022 ExtensionType enum, u16). Checked against live PYUSD 2026-12-11,
// whose mint carries 3,12,1,4,16,14,18,19 = MintCloseAuthority, PermanentDelegate, TransferFeeConfig,
// ConfidentialTransferMint, ConfidentialTransferFeeConfig, TransferHook, MetadataPointer, TokenMetadata.
export const EXT = { 1: "TransferFeeConfig", 2: "TransferFeeAmount", 3: "MintCloseAuthority", 4: "ConfidentialTransferMint", 5: "ConfidentialTransferAccount",
  6: "DefaultAccountState", 7: "ImmutableOwner", 8: "MemoTransfer", 9: "NonTransferable", 10: "InterestBearingConfig", 11: "CpiGuard",
  12: "PermanentDelegate", 13: "NonTransferableAccount", 14: "TransferHook", 15: "TransferHookAccount", 16: "ConfidentialTransferFeeConfig",
  17: "ConfidentialTransferFeeAmount", 18: "MetadataPointer", 19: "TokenMetadata", 20: "GroupPointer", 21: "TokenGroup", 22: "GroupMemberPointer",
  23: "TokenGroupMember", 24: "ConfidentialMintBurn", 25: "ScaledUiAmount", 26: "Pausable", 27: "PausableAccount" };
export const EXT_ID = Object.fromEntries(Object.entries(EXT).map(([k, v]) => [v, Number(k)]));

function decodeExtension(type, v) {
  const name = EXT[type] || `Unknown(${type})`;
  const e = { type, name };
  try {
    if (type === 1 && v.length >= 108) {   // authority, withdraw authority, withheld u64, older{epoch,max,bps}, newer{epoch,max,bps}
      const fee = (o) => ({ epoch: u64(v, o).toString(), maximum_fee: u64(v, o + 8).toString(), bps: u16(v, o + 16) });
      Object.assign(e, { authority: optKey(v, 0), older: fee(72), newer: fee(90) });
      e.max_bps = Math.max(e.older.bps, e.newer.bps);
    } else if (type === 3) e.authority = optKey(v, 0);
    else if (type === 6) e.state = ["uninitialized", "initialized", "frozen"][v[0]] || String(v[0]);
    else if (type === 12) e.delegate = optKey(v, 0);
    else if (type === 14) { e.authority = optKey(v, 0); e.program_id = optKey(v, 32); }
    else if (type === 26) { e.authority = optKey(v, 0); e.paused = v[32] === 1; }
  } catch { e.decode_error = true; }
  return e;
}

// data: Uint8Array of the mint account; owner: program id (base58)
export function decodeMint(data, owner) {
  if (data.length < 82) throw new Error(`mint account too short (${data.length} bytes)`);
  const out = {
    program: owner === TOKEN_2022_PROGRAM ? "token-2022" : owner === TOKEN_PROGRAM ? "spl-token" : "unknown",
    mint_authority: u32(data, 0) === 1 ? key(data, 4) : null,
    supply: u64(data, 36).toString(),
    decimals: data[44],
    initialized: data[45] === 1,
    freeze_authority: u32(data, 46) === 1 ? key(data, 50) : null,
    extensions: [],
  };
  // Token-2022 mint with extensions: base padded to 165 bytes, account type byte at 165 (1 = Mint), TLV from 166.
  if (out.program === "token-2022" && data.length > 166 && data[165] === 1) {
    let o = 166;
    while (o + 4 <= data.length) {
      const type = u16(data, o), len = u16(data, o + 2);
      if (type === 0) break;   // Uninitialized: end of used space
      if (o + 4 + len > data.length) { out.extensions.push({ type, name: EXT[type] || `Unknown(${type})`, decode_error: true }); break; }
      out.extensions.push(decodeExtension(type, data.subarray(o + 4, o + 4 + len)));
      o += 4 + len;
    }
  }
  return out;
}

// Keyed RPC providers (e.g. Helius ?api-key=) put the secret in the URL: only the origin may be shown or cached (some providers put the key in the path).
export function publicRpcUrl(rpcUrl) {
  try { const u = new URL(rpcUrl); return u.origin; } catch { return "invalid-rpc-url"; }
}

export async function rpcCall(rpcUrl, method, params, opts = {}) {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
  const shown = publicRpcUrl(rpcUrl);
  let r;
  try { r = await getJson(rpcUrl, { ...opts, method: "POST", body, cacheKey: `rpc:${shown}:${body}` }); }
  catch (e) { const err = new Error(String(e && e.message || e).split(rpcUrl).join(shown)); if (e && e.status) err.status = e.status; throw err; }
  if (r.data && r.data.error) throw new Error(`RPC ${method}: ${r.data.error.message || JSON.stringify(r.data.error)}`);
  return { result: r.data && r.data.result, fetched_at: r.fetched_at, from_cache: r.from_cache };
}

// Returns the decoded mint plus the source description (RPC URL + method + params) for citing.
export async function readMint(mint, { rpcUrl = DEFAULT_RPC, kv, now } = {}) {
  const params = [mint, { encoding: "base64", commitment: "confirmed" }];
  const { result, fetched_at } = await rpcCall(rpcUrl, "getAccountInfo", params, { kv, now, fresh_s: 30 });
  const source = { url: publicRpcUrl(rpcUrl), method: "getAccountInfo", params, slot: result && result.context ? result.context.slot : null };
  const v = result && result.value;
  if (!v) return { exists: false, source, fetched_at };
  const owner = v.owner;
  if (owner !== TOKEN_PROGRAM && owner !== TOKEN_2022_PROGRAM) return { exists: true, is_mint: false, owner, source, fetched_at };
  const data = Uint8Array.from(atob(v.data[0]), (c) => c.charCodeAt(0));
  return { exists: true, is_mint: true, owner, ...decodeMint(data, owner), source, fetched_at };
}

// Compare our RPC read with CoinGecko's mint/freeze flags. RPC is authoritative (it is the chain); a disagreement
// usually means CoinGecko's copy is stale, so we report it rather than silently picking one.
export function compareWithCg(chain, cgInfo) {
  const rows = [];
  for (const f of ["mint_authority", "freeze_authority"]) {
    const rpcActive = chain[f] !== null;
    const c = cgInfo && cgInfo[f] ? cgInfo[f].active : null;
    rows.push({ field: f, rpc_active: rpcActive, rpc_value: chain[f], cg_active: c, cg_raw: cgInfo && cgInfo[f] ? cgInfo[f].raw : null,
      agree: c === null ? null : c === rpcActive });
  }
  return rows;
}
