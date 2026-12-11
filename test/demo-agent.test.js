// Demo agent (offline replay of 2026-12-11 live data): it must follow the verdicts and never send anything.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

test("demo agent: allow -> simulated buy, size-only warn -> smaller buy, other warn -> hold, block -> skip", () => {
  const cli = new URL("../bin/demo-agent.js", import.meta.url).pathname;
  const r = spawnSync(process.execPath, [cli, "--offline", "--json"], { env: { ...process.env, CG_API_KEY: "" }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.simulated, true);
  const act = Object.fromEntries(out.results.map((x) => [x.token, x.action]));
  assert.deepEqual(act, { JUP: "BUY $100 (simulated)", Bonk: "BUY $25000 (simulated)", PYUSD: "HOLD: ask human", UP: "SKIP: blocked", LIBRA: "SKIP: blocked" });
  for (const x of out.results) if (x.simulated_order) assert.equal(x.simulated_order.sent, false);
  assert.equal(out.results.find((x) => x.token === "Bonk").steps.length, 2);
});
