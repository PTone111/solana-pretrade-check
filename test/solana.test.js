import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeMint, b58encode, b58decode, isMint, compareWithCg, TOKEN_PROGRAM, TOKEN_2022_PROGRAM, readMint, DEFAULT_RPC } from "../src/solana.js";
import { buildMint, ext, authorityAddr, installFixture } from "./fixtures/scenarios.js";
import { _clearCache } from "../src/http.js";

test("base58 round trip and mint validation", () => {
  const b = Uint8Array.from({ length: 32 }, (_, i) => i);
  assert.deepEqual(b58decode(b58encode(b)), b);
  assert.equal(b58encode(new Uint8Array(32)), "11111111111111111111111111111111");
  assert.ok(isMint("So11111111111111111111111111111111111111112"));
  assert.ok(isMint("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"));
  assert.ok(!isMint("0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82"));
  assert.ok(!isMint("abc"));
});

test("decodes SPL mint with revoked authorities", () => {
  const m = decodeMint(buildMint({ decimals: 9, supply: 123456789n }), TOKEN_PROGRAM);
  assert.equal(m.program, "spl-token"); assert.equal(m.mint_authority, null); assert.equal(m.freeze_authority, null);
  assert.equal(m.decimals, 9); assert.equal(m.supply, "123456789"); assert.deepEqual(m.extensions, []);
});

test("decodes active mint and freeze authority", () => {
  const m = decodeMint(buildMint({ mintAuth: 1, freezeAuth: 2 }), TOKEN_PROGRAM);
  assert.equal(m.mint_authority, authorityAddr(1)); assert.equal(m.freeze_authority, authorityAddr(2));
});

test("decodes Token-2022 extensions: fee bps, delegate, hook, frozen default, pausable", () => {
  const data = buildMint({ extensions: [ext.transferFee(250), ext.permanentDelegate(10), ext.transferHook(11), ext.defaultFrozen(), ext.pausable(true), ext.metadataPointer()] });
  const m = decodeMint(data, TOKEN_2022_PROGRAM);
  const by = Object.fromEntries(m.extensions.map((e) => [e.name, e]));
  assert.equal(m.program, "token-2022");
  assert.equal(by.TransferFeeConfig.max_bps, 250); assert.equal(by.TransferFeeConfig.authority, authorityAddr(9));
  assert.equal(by.PermanentDelegate.delegate, authorityAddr(10));
  assert.equal(by.TransferHook.program_id, authorityAddr(12));
  assert.equal(by.DefaultAccountState.state, "frozen");
  assert.equal(by.Pausable.paused, true);
  assert.ok(by.MetadataPointer);
});

test("too-short account is rejected", () => assert.throws(() => decodeMint(new Uint8Array(10), TOKEN_PROGRAM)));

test("readMint via RPC fixture records source and slot", async () => {
  _clearCache();
  const { scenario, calls } = installFixture("rug");
  const m = await readMint(scenario.mint);
  assert.equal(m.is_mint, true); assert.equal(m.mint_authority, authorityAddr(1));
  assert.equal(m.source.method, "getAccountInfo"); assert.equal(m.source.slot, 400000000);
  assert.equal(JSON.parse(calls[0].body).params[1].encoding, "base64");
});

test("compareWithCg flags disagreement, unknown CG is not a disagreement", () => {
  const rows = compareWithCg({ mint_authority: "X", freeze_authority: null }, { mint_authority: { active: false, raw: "no" }, freeze_authority: { active: null, raw: null } });
  assert.equal(rows[0].agree, false); assert.equal(rows[1].agree, null);
});

test("keyed RPC URL never appears in source or error messages", async () => {
  _clearCache();
  const KEYED = "https://rpc.example.com/v1?api-key=SECRET123";
  const { scenario, calls } = installFixture("rug");
  const real = globalThis.fetch;
  const fixtureFetch = globalThis.fetch;
  globalThis.fetch = (url, opt) => fixtureFetch(url === KEYED ? DEFAULT_RPC : url, opt);
  try {
    const m = await readMint(scenario.mint, { rpcUrl: KEYED });
    assert.equal(m.source.url, "https://rpc.example.com");
    assert.ok(!JSON.stringify(m).includes("SECRET123"));
    _clearCache();
    globalThis.fetch = async () => new Response(JSON.stringify({ error: "forbidden" }), { status: 403 });
    await assert.rejects(readMint(scenario.mint, { rpcUrl: KEYED }), (e) => { assert.ok(!String(e.message).includes("SECRET123"), e.message); assert.match(e.message, /403/); return true; });
  } finally { globalThis.fetch = real; }
});
