// Replays a live fixture (bin/capture-live.js, bin/capture-jupiter.js) as globalThis.fetch: no network.
import fs from "node:fs";
import path from "node:path";
const DIR = path.join(path.dirname(new URL(import.meta.url).pathname), "live");
export const load = (name) => JSON.parse(fs.readFileSync(path.join(DIR, `${name}.json`), "utf8"));
export function replay(fx, { failHosts = [] } = {}) {
  const seen = [];
  globalThis.fetch = async (url) => {
    const u = String(url); seen.push(u);
    if (failHosts.some((h) => u.includes(h))) throw new Error("simulated outage: " + u);
    if (u === fx.rpc_url) return Response.json(fx.rpc_getAccountInfo);
    const r = fx.responses[u];
    if (r && r.__status) return Response.json(r.body, { status: r.__status });
    if (r) return Response.json(r);
    throw new Error("not in fixture: " + u);
  };
  return seen;
}
