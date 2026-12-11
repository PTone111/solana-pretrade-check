// Pre-trade check: token mint + buy size -> allow / warn / block, with every reason, its threshold and its source.
// Inputs come from CoinGecko (cg.js) and a read-only Solana RPC (solana.js). Price impact uses Jupiter when a quote
// function is supplied; otherwise it is estimated from pool liquidity (constant-product approximation).
import { cgSnapshot, WSOL } from "./cg.js";
import { readMint, compareWithCg, DEFAULT_RPC } from "./solana.js";
import { jupiterImpact } from "./jupiter.js";

// CoinGecko attribution guide (brand.coingecko.com/resources/attribution-guide): on-chain data via the CoinGecko API.
export const ATTRIBUTION = { text: "Powered by Coingecko API", url: "https://www.coingecko.com/en/api/?utm_source=solana-pretrade-check&utm_medium=referral" };

export const CFG = {
  // block floor lowered 10k -> 5k on 2026-12-11: a freshly graduated pump.fun token (UP) had $8.4k in its PumpSwap
  // pool at SOL $58. Exit risk for small buys is covered by price_impact, which scales with the buy size.
  liquidity_usd: { block_below: 5000, warn_below: 50000 },
  price_impact_pct: { warn_above: 1, block_above: 5 },
  // CoinGecko's top-10 bucket includes pools, CEX and treasury wallets: live JUP 64.7%, SOL 59.8%, PYUSD 84.6%,
  // LIBRA (Feb 2025 rug) 98.8%. Established tokens are therefore capped at info; others warn > 50, block > 80.
  top10_pct: { warn_above: 50, block_above: 80 },
  developer_pct: { warn_above: 10, block_above: 30 },
  transfer_fee_bps: { warn_above: 100, block_above: 1000 },
  young_token_hours: 24,
  price_gap_pct_warn: 5,
  // "established": deep liquidity and listed/verified. Owner powers there mean a centralised issuer (USDC, PYUSD),
  // not a rug setup, so authority and concentration findings are capped at warn.
  mature: { liquidity_usd: 1000000 },
  pool_min_reserve_usd: 1000, pools_used: 5,
  // LIBRA's remaining SOL/USDC pools (2026-12-11) were dead DLMM pools: zero 24h volume, priced 8x-385x the aggregate
  // price. Their reserve is not executable depth. With 2+ candidate pools, ones this far from the aggregate are dropped.
  pool_price_outlier_ratio: 0.5,
};
const RANK = { pass: 0, info: 0, warn: 1, block: 2 };
const r2 = (x) => (x === null || x === undefined ? null : Math.round(x * 100) / 100);

// Which pools count as real depth. Live data showed two failure modes (2026-12-11):
//  - spam pairs: USDC's and SOL's pool lists are topped by "Stellar / USDC", "MONERO / SOL" at $0.8-9.8B reserve;
//  - one-sided pools: LIBRA had a "LIBRA / USDC" pool at $20M reserve against a $448k market cap, i.e. almost all LIBRA.
//  - dead pools: see CFG.pool_price_outlier_ratio.
// A pool counts only if it pairs the token with SOL/USDC/USDT, its reserve does not exceed the token's market cap and
// (when 2+ pools qualify) its price is within the outlier ratio of the aggregate price.
export function classifyPools(pools, marketCapUsd, refPriceUsd) {
  const used = [], excluded = [];
  for (const p of Array.isArray(pools) ? pools : []) {
    if (!(p.reserve_usd >= CFG.pool_min_reserve_usd)) continue;
    const cap = marketCapUsd || p.market_cap_usd || p.fdv_usd;
    if (!p.counterpart_trusted) excluded.push({ ...p, reason: "untrusted_pair" });
    else if (cap && p.reserve_usd > cap) excluded.push({ ...p, reason: "reserve_exceeds_market_cap" });
    else used.push(p);
  }
  let kept = used;
  if (refPriceUsd > 0 && used.length >= 2) {
    kept = [];
    for (const p of used) {
      const off = p.token_price_usd > 0 ? Math.abs(p.token_price_usd / refPriceUsd - 1) : 0;
      if (off > CFG.pool_price_outlier_ratio) excluded.push({ ...p, reason: "price_outlier" }); else kept.push(p);
    }
  }
  const byReserve = (a, b) => b.reserve_usd - a.reserve_usd;
  return { used: kept.sort(byReserve), excluded: excluded.sort(byReserve) };
}
function poolDepth(pools, marketCapUsd, refPriceUsd) {
  const { used: all, excluded } = classifyPools(pools, marketCapUsd, refPriceUsd);
  const used = all.slice(0, CFG.pools_used);
  return { used, excluded, total: used.reduce((s, p) => s + p.reserve_usd, 0) };
}
// Buying with x USD against a constant-product pool whose quote side holds q USD: execution price is (q+x)/q of mid,
// so impact vs mid = x / (q + x). q ~ reserve/2. Splitting across pools optimally behaves like one pool with the summed
// depth, which is what an aggregator approximates. CLMM/DLMM depth near the price can differ: it is an estimate.
export function estimateImpact(amountUsd, pools, marketCapUsd, refPriceUsd) {
  const { used, total } = poolDepth(pools, marketCapUsd, refPriceUsd);
  if (!used.length || !(amountUsd > 0)) return null;
  const q = total / 2, qBest = used[0].reserve_usd / 2;
  return { method: "pool_liquidity_estimate", aggregate_pct: (amountUsd / (q + amountUsd)) * 100, best_pool_pct: (amountUsd / (qBest + amountUsd)) * 100,
    pools_used: used.length, depth_usd: total, note: "Constant-product approximation over the top pools by reserve; concentrated-liquidity pools can be deeper or shallower near the current price." };
}

export async function check(mint, opts = {}) {
  const now = opts.now ?? Date.now();
  if (!(opts.amount_usd > 0) && !(opts.amount_sol > 0)) throw new Error("amount_usd or amount_sol must be > 0");
  const [cgR, rpcR] = await Promise.allSettled([
    opts.cg ? opts.cg(mint) : opts.cgKey ? cgSnapshot(mint, { key: opts.cgKey, kv: opts.kv, now, withSol: opts.amount_sol > 0 }) : Promise.reject(new Error("CG_API_KEY is not set")),
    readMint(mint, { rpcUrl: opts.rpcUrl || DEFAULT_RPC, kv: opts.kv, now }),
  ]);
  const cg = cgR.status === "fulfilled" ? cgR.value : null;
  const chain = rpcR.status === "fulfilled" ? rpcR.value : null;
  const info = cg && cg.info && !cg.info.error ? cg.info : null;
  const pools = cg && Array.isArray(cg.pools) ? cg.pools : null;
  const price = cg && cg.price && !cg.price.error ? cg.price : null;
  if (!info && !pools && !chain) throw new Error("no data: CoinGecko and Solana RPC both unavailable");
  if (chain && !chain.exists) return { _status: 404, error: "mint_not_found", mint, source: chain.source };
  if (chain && chain.exists && !chain.is_mint) return { _status: 400, error: "not_a_token_mint", mint, owner: chain.owner, source: chain.source };

  const checks = [];
  const add = (id, level, value, threshold, sources, en, zh) => checks.push({ id, level, value, threshold, sources: [].concat(sources || []).filter(Boolean), en, zh });
  const rpcSrc = chain ? `${chain.source.url} getAccountInfo(${mint})` : null;

  // ---- amount in USD ----
  let amountUsd = opts.amount_usd > 0 ? opts.amount_usd : null; let solPrice = null;
  if (!amountUsd) {
    solPrice = mint === WSOL ? price && price.price_usd : cg && cg.sol_price && !cg.sol_price.error ? cg.sol_price.price_usd : null;
    if (solPrice) amountUsd = opts.amount_sol * solPrice;
  }

  // ---- liquidity, maturity ----
  const mcap = price ? price.market_cap_usd : null;
  const refPrice = price ? price.price_usd : null;
  const depth = poolDepth(pools, mcap, refPrice);
  // When pools came back but none qualified, liquidity is 0: price.total_reserve_usd sums the same spam pools.
  const havePools = !!(pools && pools.length);
  const liquidity = depth.used.length ? depth.total : havePools ? 0 : price && price.total_reserve_usd;
  const liqSrc = havePools ? pools[0].source : price && price.source;
  const mature = !!(liquidity >= CFG.mature.liquidity_usd && info && (info.gt_verified || info.coingecko_coin_id));
  const cap = (lvl) => (mature && lvl === "block" ? "warn" : lvl);

  // ---- authorities: RPC is the chain; CoinGecko is the fallback and cross-check ----
  for (const [f, en, zh] of [["mint_authority", "Mint authority is active: supply can be increased at any time.", "增发权限未放弃：可随时增发稀释。"],
    ["freeze_authority", "Freeze authority is active: your token account can be frozen so you cannot sell.", "冻结权限未放弃：你的代币账户可能被冻结而无法卖出。"]]) {
    const rpcActive = chain ? chain[f] !== null : null; const cgActive = info ? info[f].active : null;
    const active = rpcActive ?? cgActive;
    const src = rpcActive !== null ? rpcSrc : info && info.source;
    if (active === null) add(f, "warn", "unknown", "must be revoked", [rpcSrc, info && info.source], `${f} could not be determined.`, `${f === "mint_authority" ? "增发" : "冻结"}权限无法确认。`);
    else if (active) add(f, cap("block"), chain ? chain[f] : info[f].raw, "must be revoked" + (mature ? " (capped at warn: established token)" : ""), src, en + (mature ? " Established issuer." : ""), zh + (mature ? "（成熟代币，按中心化发行方处理）" : ""));
    else add(f, "pass", "revoked", "must be revoked", src, `${f} revoked.`, `${f === "mint_authority" ? "增发" : "冻结"}权限已放弃。`);
  }
  if (chain && info) for (const row of compareWithCg(chain, info)) if (row.agree === false)
    add("source_mismatch_" + row.field, "info", { rpc: row.rpc_value, coingecko: row.cg_raw }, "RPC and CoinGecko agree", [rpcSrc, info.source],
      `RPC and CoinGecko disagree on ${row.field}; the on-chain value is used.`, `链上与 CoinGecko 的${row.field}不一致，以链上为准。`);

  // ---- Token-2022 extensions ----
  if (chain && chain.program === "token-2022") {
    for (const e of chain.extensions) {
      if (e.name === "NonTransferable") add("ext_non_transferable", "block", true, "must be absent", rpcSrc, "Token is non-transferable: you could not sell it.", "不可转让代币：买入后无法卖出。");
      else if (e.name === "PermanentDelegate" && e.delegate) add("ext_permanent_delegate", cap("block"), e.delegate, "must be absent", rpcSrc, "Permanent delegate can move or burn tokens from any holder.", "永久委托人可从任何持有人账户转走或销毁代币。");
      else if (e.name === "DefaultAccountState" && e.state === "frozen") add("ext_default_frozen", cap("block"), "frozen", "new accounts not frozen", rpcSrc, "New token accounts start frozen; you may be unable to sell until the issuer thaws you.", "新账户默认冻结：发行方解冻前可能无法卖出。");
      else if (e.name === "TransferHook" && e.program_id) add("ext_transfer_hook", "warn", e.program_id, "no hook program", rpcSrc, "Transfer hook program runs on every transfer and can block sells.", "每次转账都会调用转账钩子程序，可能阻止卖出。");
      else if (e.name === "TransferFeeConfig") {
        const bps = e.max_bps; const lvl = bps > CFG.transfer_fee_bps.block_above ? "block" : bps > CFG.transfer_fee_bps.warn_above ? "warn" : e.authority && !mature ? "warn" : bps > 0 ? "info" : "pass";
        add("ext_transfer_fee", lvl, { bps, fee_authority: e.authority }, `warn > ${CFG.transfer_fee_bps.warn_above} bps or fee authority set, block > ${CFG.transfer_fee_bps.block_above} bps`, rpcSrc,
          `Transfer fee ${bps / 100}%${e.authority ? ", fee authority can change it" : ""}.`, `转账费 ${bps / 100}%${e.authority ? "，费率权限未放弃可调整" : ""}。`);
      } else if (e.name === "Pausable") add("ext_pausable", e.paused ? "block" : "warn", { paused: e.paused, authority: e.authority }, "not pausable", rpcSrc, e.paused ? "Token transfers are paused." : "Issuer can pause all transfers.", e.paused ? "代币转账已暂停。" : "发行方可暂停全部转账。");
      else if (e.name === "MintCloseAuthority" && e.authority) add("ext_mint_close", "info", e.authority, null, rpcSrc, "Mint close authority set.", "设有 mint 关闭权限。");
      else if (/^Unknown/.test(e.name) || e.decode_error) add("ext_unknown", "warn", e.name, "known extensions only", rpcSrc, `Unrecognised Token-2022 extension ${e.name}.`, `无法识别的 Token-2022 扩展 ${e.name}。`);
    }
  }

  // ---- CoinGecko risk fields ----
  if (info) {
    if (info.is_honeypot === true) add("honeypot", "block", info.is_honeypot_raw, "must not be flagged", info.source, "CoinGecko flags this token as a honeypot.", "CoinGecko 标记为蜜罐。");
    else add("honeypot", info.is_honeypot === false ? "pass" : "info", info.is_honeypot_raw, "must not be flagged", info.source, info.is_honeypot === false ? "Not flagged as honeypot." : "Honeypot status unknown at CoinGecko.", info.is_honeypot === false ? "未被标记为蜜罐。" : "CoinGecko 蜜罐状态未知。");
    if (info.top10_pct !== null) {
      const v = info.top10_pct; const raw = v > CFG.top10_pct.block_above ? "block" : v > CFG.top10_pct.warn_above ? "warn" : "pass";
      const lvl = mature && raw !== "pass" ? "info" : raw;
      add("top10_concentration", lvl, r2(v), `warn > ${CFG.top10_pct.warn_above}%, block > ${CFG.top10_pct.block_above}%` + (mature ? " (info only: established token)" : ""), info.source,
        `Top 10 holders own ${r2(v)}% of supply (includes pools, CEX and treasury wallets).`, `前 10 持币地址占 ${r2(v)}%（含池子、交易所和金库地址）。`);
    }
    if (info.developer_holding_pct !== null) {
      const v = info.developer_holding_pct; const lvl = v > CFG.developer_pct.block_above ? cap("block") : v > CFG.developer_pct.warn_above ? "warn" : "pass";
      add("developer_holding", lvl, { pct: r2(v), developer: info.developer_address }, `warn > ${CFG.developer_pct.warn_above}%, block > ${CFG.developer_pct.block_above}%`, info.source,
        `Developer wallet holds ${r2(v)}% of supply.`, `开发者钱包持有 ${r2(v)}%。`);
    }
    if (info.launchpad && !info.launchpad.completed) add("bonding_curve", "warn", info.launchpad, "graduated to a DEX pool", info.source, "Token is still on a launchpad bonding curve.", "代币仍在发射平台联合曲线上，未上 DEX 池。");
  } else add("coingecko_info", "warn", cg && cg.info ? cg.info.error : String((cgR.reason && cgR.reason.message) || "unavailable"), "available", null, "CoinGecko token info unavailable: honeypot, holder and developer checks were skipped.", "CoinGecko 代币信息不可用：蜜罐、持币集中度、开发者持仓未检查。");

  // ---- liquidity and price impact ----
  if (liquidity === null || liquidity === undefined) add("liquidity", "warn", "unknown", `block < $${CFG.liquidity_usd.block_below}`, null, "No pool liquidity data.", "无池子流动性数据。");
  else add("liquidity", liquidity < CFG.liquidity_usd.block_below ? "block" : liquidity < CFG.liquidity_usd.warn_below ? "warn" : "pass", Math.round(liquidity),
    `block < $${CFG.liquidity_usd.block_below}, warn < $${CFG.liquidity_usd.warn_below}`, liqSrc, `Liquidity across top SOL/USDC/USDT pools $${Math.round(liquidity)}.`, `SOL/USDC/USDT 主要池子流动性合计 $${Math.round(liquidity)}。`);
  if (depth.excluded.length) add("pools_excluded", "info", depth.excluded.slice(0, 5).map((p) => ({ name: p.name, dex: p.dex_id, reserve_usd: Math.round(p.reserve_usd), reason: p.reason })),
    `SOL/USDC/USDT pair, reserve <= market cap, price within ${CFG.pool_price_outlier_ratio * 100}% of aggregate`, pools[0].source, `${depth.excluded.length} pools not counted as liquidity (non-SOL/USDC/USDT pair, reserve above market cap, or price far from the aggregate).`,
    `${depth.excluded.length} 个池子未计入流动性（非 SOL/USDC/USDT 交易对、储备超过市值或价格严重偏离）。`);

  let impact = null;
  if (amountUsd) {
    // opts.jupiter: true = live Jupiter quote (src/jupiter.js), a function = injected quote (tests), falsy = estimate only.
    const jupFn = typeof opts.jupiter === "function" ? opts.jupiter : opts.jupiter ? (m, s) => jupiterImpact(m, s, { now, key: opts.jupKey }) : null;
    let jup = null;
    if (jupFn) { try { jup = await jupFn(mint, { amountUsd, amountSol: opts.amount_sol, solPriceUsd: solPrice || (cg && cg.sol_price && cg.sol_price.price_usd) }); } catch { jup = null; } }
    if (jup && jup.no_route) add("jupiter_route", "warn", jup.code, "Jupiter finds a route for this buy", jup.source,
      "Jupiter found no swap route for this buy: the token may not be tradable right now.", "Jupiter 找不到这笔买入的兑换路径：该代币当前可能无法交易。");
    if (jup && !jup.no_route) impact = jup;
    if (!impact) {
      impact = estimateImpact(amountUsd, pools, mcap, refPrice);
      if (impact && jupFn) impact.fallback_reason = jup && jup.no_route ? "jupiter_no_route" : "jupiter_unavailable";
    }
    if (impact) {
      const v = impact.aggregate_pct ?? impact.price_impact_pct;
      add("price_impact", v > CFG.price_impact_pct.block_above ? "block" : v > CFG.price_impact_pct.warn_above ? "warn" : "pass", r2(v),
        `warn > ${CFG.price_impact_pct.warn_above}%, block > ${CFG.price_impact_pct.block_above}%`, impact.source || depth.used.map((p) => p.source)[0],
        `${impact.method === "jupiter_quote" ? "Jupiter quoted" : "Estimated"} price impact for $${r2(amountUsd)}: ${r2(v)}% (${impact.method}).`, `买入 $${r2(amountUsd)} ${impact.method === "jupiter_quote" ? "Jupiter 实时报价" : "按池子流动性估算"}价格冲击 ${r2(v)}%。`);
    } else add("price_impact", "warn", "unknown", `block > ${CFG.price_impact_pct.block_above}%`, null, "Price impact could not be estimated.", "无法估算价格冲击。");
  } else add("amount_usd", "warn", "unknown", "SOL price needed", null, "SOL price unavailable: buy size could not be converted to USD.", "无 SOL 价格，无法把买入金额换算成美元。");

  // ---- age, price consistency ----
  // The pools endpoint returns at most 20 pools ranked by activity, not age: USDC's list held only pools from the last
  // 10 days. So "oldest returned pool" is a lower bound on age, and established tokens never get an age warning.
  const created = (pools || []).map((p) => Date.parse(p.created_at)).filter(Number.isFinite);
  if (created.length) {
    const ageH = (now - Math.min(...created)) / 3600000;
    add("token_age", ageH < CFG.young_token_hours && !mature ? "warn" : "pass", r2(ageH), `warn < ${CFG.young_token_hours} h since first pool (lower bound)`, pools[0].source,
      `Oldest listed pool is ${r2(ageH)} hours old.`, `所列最早的池子创建于 ${r2(ageH)} 小时前。`);
  }
  if (price && price.price_usd && depth.used[0] && depth.used[0].token_price_usd) {
    const gap = Math.abs(depth.used[0].token_price_usd / price.price_usd - 1) * 100;
    if (gap > CFG.price_gap_pct_warn) add("price_gap", "warn", r2(gap), `warn > ${CFG.price_gap_pct_warn}%`, [price.source, depth.used[0].source],
      `Top pool price differs from aggregate price by ${r2(gap)}%.`, `主池价格与综合价格相差 ${r2(gap)}%。`);
  }
  const sus = (pools || []).reduce((s, p) => s + (p.community_sus_report || 0), 0);
  if (sus > 0) add("community_reports", "info", sus, null, pools[0].source, `${sus} community suspicious reports on its pools.`, `池子有 ${sus} 条社区可疑举报。`);

  const worst = checks.reduce((m, c) => Math.max(m, RANK[c.level]), 0);
  const verdict = ["allow", "warn", "block"][worst];
  const flagged = checks.filter((c) => RANK[c.level] === worst && worst > 0);
  return {
    mint, symbol: info ? info.symbol : null, name: info ? info.name : null,
    verdict,
    amount: { usd: r2(amountUsd), sol: opts.amount_sol ?? null, sol_price_usd: solPrice },
    summary_en: verdict === "allow" ? "No blocking or warning findings for this buy size." : `[${verdict}] ` + flagged.map((c) => c.en).join(" "),
    summary_zh: verdict === "allow" ? "该买入金额下未发现警告或拦截项。" : `【${verdict === "block" ? "拦截" : "警告"}】` + flagged.map((c) => c.zh).join(""),
    checks,
    estimates: { price_usd: price ? price.price_usd : null, liquidity_usd: liquidity ? Math.round(liquidity) : null, price_impact: impact, established_token: mature },
    chain: chain ? { program: chain.program, mint_authority: chain.mint_authority, freeze_authority: chain.freeze_authority, decimals: chain.decimals, supply: chain.supply, extensions: chain.extensions, slot: chain.source.slot } : { error: String(rpcR.reason && rpcR.reason.message || rpcR.reason).slice(0, 160) },
    sources: [...new Set(checks.flatMap((c) => c.sources))],
    as_of: new Date(now).toISOString(),
    thresholds: CFG,
    attribution: ATTRIBUTION,
    disclaimer: "Risk check on public data, not financial advice. Read-only: places no orders, holds no keys.",
  };
}
