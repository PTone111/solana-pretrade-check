#!/usr/bin/env node
// Add live Jupiter quotes to an existing live fixture: node bin/capture-jupiter.js name=100,5000 [name=100 ...]
// For each buy size (USD) it records the main quote and the reference quote that src/jupiter.js asks for, keyed by URL.
// Error answers (e.g. TOKEN_NOT_TRADABLE) are stored as { __status, body }. Keyless lite-api: no secret is involved.
import fs from "node:fs";
import path from "node:path";
import { inputFor, refInput, quoteUrl } from "../src/jupiter.js";

const dir = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "test", "fixtures", "live");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
for (const arg of process.argv.slice(2)) {
  const [name, sizes] = arg.split("=");
  const file = path.join(dir, `${name}.json`);
  const fx = JSON.parse(fs.readFileSync(file, "utf8"));
  for (const usd of sizes.split(",").map(Number)) {
    const input = inputFor(fx.mint, { amountUsd: usd });
    for (const u of [quoteUrl(fx.mint, input), quoteUrl(fx.mint, refInput(input))]) {
      const r = await fetch(u, { headers: { accept: "application/json" } });
      const body = await r.json().catch(() => null);
      fx.responses[u] = r.ok ? body : { __status: r.status, body };
      console.log(name, usd, r.status, u.slice(0, 90));
      await sleep(400);
    }
  }
  fx.jupiter_captured_at = new Date().toISOString();
  fs.writeFileSync(file, JSON.stringify(fx));
}
