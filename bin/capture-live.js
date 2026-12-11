#!/usr/bin/env node
// Capture live CoinGecko + RPC responses for regression tests: node bin/capture-live.js name=MINT [name=MINT ...]
// Writes test/fixtures/live/<name>.json with the raw bodies, keyed by the request URL. The API key travels only in
// the x-cg-pro-api-key header and is never written: the saved URLs carry no secret.
import fs from "node:fs";
import path from "node:path";
import { urls, cgKey, CG_BASE } from "../src/cg.js";
import { DEFAULT_RPC } from "../src/solana.js";

const dir = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "test", "fixtures", "live");
fs.mkdirSync(dir, { recursive: true });
const key = cgKey();

async function get(url) {
  const r = await fetch(url, { headers: { accept: "application/json", "x-cg-pro-api-key": key } });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${url}`);
  return r.json();
}
for (const arg of process.argv.slice(2)) {
  const [name, mint] = arg.split("=");
  const capturedAt = new Date().toISOString();
  const responses = {};
  for (const u of [urls.info(mint), urls.pools(mint), urls.price([mint])]) responses[u] = await get(u);
  const rpcBody = { jsonrpc: "2.0", id: 1, method: "getAccountInfo", params: [mint, { encoding: "base64", commitment: "confirmed" }] };
  const rpc = await (await fetch(DEFAULT_RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(rpcBody) })).json();
  const out = { name, mint, captured_at: capturedAt, cg_base: CG_BASE, rpc_url: DEFAULT_RPC, responses, rpc_getAccountInfo: rpc };
  const s = JSON.stringify(out);
  if (s.includes(key)) throw new Error("refusing to write: key found in captured data");
  fs.writeFileSync(path.join(dir, `${name}.json`), s);
  console.log(`${name}: ${(s.length / 1024).toFixed(0)} KB`);
}
