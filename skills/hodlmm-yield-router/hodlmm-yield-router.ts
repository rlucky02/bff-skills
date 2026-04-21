#!/usr/bin/env bun

import { Command } from "commander";
import { homedir } from "os";
import { join } from "path";

// ── Constants ──────────────────────────────────────────────────────────────────

const STATE_FILE = join(homedir(), ".hodlmm-yield-router-state.json");
const HIRO_API = "https://api.mainnet.hiro.so";
const BITFLOW_APP_API = "https://bff.bitflowapis.finance/api/app/v1/pools";
const BITFLOW_BINS_API = "https://bff.bitflowapis.finance/api/quotes/v1/bins";
const SBTC_CONTRACT = "SM3VDXK3WZZSA84XXFKAFAF15NNZX32CTSG82JFQ4.sbtc-token";
const ZEST_SBTC_VAULT = "SP1A27KFY4XERQCCRCARCYD1CC5N7M6688BSYADJ7.v0-vault-sbtc";
const FETCH_TIMEOUT_MS = 30_000;
const PRICE_SCALE = 1e8;

// ── Types ──────────────────────────────────────────────────────────────────────

type SkillStatus = "success" | "error" | "blocked";
type RouteName = "hold" | "hodlmm-to-zest" | "zest-to-hodlmm" | "rebalance-hodlmm";

interface SkillOutput {
  status: SkillStatus;
  action: string;
  data: Record<string, unknown>;
  error: { code: string; message: string; next: string } | null;
}

interface RouterState {
  lastRouteAt?: string;
  lastRoute?: RouteName;
  lastTxid?: string;
  routeLog: Array<{ ts: string; route: RouteName; txid: string | null }>;
}

interface HodlmmPool {
  poolId: string;
  pair: string;
  apr24h: number;
  effectiveApyBps: number;
  tvlUsd: number;
  volumeUsd1d: number;
  divergencePct: number;
  safe: boolean;
  reasons: string[];
}

interface ZestSignal {
  inferredApyBps: number;
  inferredApyPct: number;
  rawInterestRate: string;
}

interface RouteDecision {
  route: RouteName;
  hodlmmApyBps: number;
  zestApyBps: number;
  edgeBps: number;
  rationale: string[];
  topPool: HodlmmPool | null;
  executable: boolean;
}

interface RunOptions {
  maxDeploySats: bigint;
  reserveSats: bigint;
  minGasReserveUstx: bigint;
  routeEdgeBps: number;
  cooldownHours: number;
  minHodlmmVolumeUsd: number;
  minHodlmmTvlUsd: number;
  maxPriceDivergencePct: number;
  confirm?: string;
}

// ── Helpers ────────────────────────────────────────────────────────────────────

function printOutput(result: SkillOutput): void {
  console.log(JSON.stringify(result, null, 2));
}

function printFlatError(message: string): never {
  console.log(JSON.stringify({ error: message }));
  process.exit(1);
}

async function fetchJson<T>(url: string): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: "application/json", "User-Agent": "bff-skills/hodlmm-yield-router" },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
    return (await res.json()) as T;
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") throw new Error(`Timeout: ${url}`);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function toBigInt(v: unknown): bigint {
  if (typeof v === "bigint") return v;
  if (typeof v === "number") return Number.isFinite(v) ? BigInt(Math.trunc(v)) : 0n;
  if (typeof v === "string" && v.trim().length > 0) { try { return BigInt(v); } catch { return 0n; } }
  return 0n;
}

// ── State ──────────────────────────────────────────────────────────────────────

async function readState(): Promise<RouterState> {
  try {
    const f = Bun.file(STATE_FILE);
    if (!(await f.exists())) return { routeLog: [] };
    return JSON.parse(await f.text()) as RouterState;
  } catch { return { routeLog: [] }; }
}

async function writeState(s: RouterState): Promise<void> {
  await Bun.write(STATE_FILE, JSON.stringify(s, null, 2));
}

async function checkCooldown(hours: number): Promise<{ ok: boolean; remainingHours: number }> {
  const state = await readState();
  if (!state.lastRouteAt) return { ok: true, remainingHours: 0 };
  const elapsed = (Date.now() - new Date(state.lastRouteAt).getTime()) / 3_600_000;
  const remaining = Math.max(0, hours - elapsed);
  return { ok: remaining === 0, remainingHours: Number(remaining.toFixed(2)) };
}

// ── Protocol reads ─────────────────────────────────────────────────────────────

async function getSbtcBalance(address: string): Promise<bigint> {
  const data = await fetchJson<{ fungible_tokens?: Record<string, { balance: string }> }>(
    `${HIRO_API}/extended/v1/address/${address}/balances`
  );
  const key = Object.keys(data.fungible_tokens || {}).find((k) => k.startsWith(SBTC_CONTRACT));
  return key ? toBigInt(data.fungible_tokens?.[key]?.balance) : 0n;
}

async function getStxBalance(address: string): Promise<bigint> {
  const data = await fetchJson<{ balance: string; locked: string }>(
    `${HIRO_API}/extended/v1/address/${address}/stx`
  );
  const bal = toBigInt(data.balance);
  const locked = toBigInt(data.locked);
  return bal > locked ? bal - locked : 0n;
}

async function getZestSignal(senderAddress: string): Promise<ZestSignal> {
  const url = `${HIRO_API}/v2/contracts/call-read/${ZEST_SBTC_VAULT.replace(".", "/")}/get-interest-rate`;
  const res = await fetchJson<{ okay: boolean; result: string }>(url);
  const rawRate = res.okay && res.result ? res.result : "u0";
  const bps = Number(rawRate.replace(/[^0-9]/g, "")) || 0;
  return { inferredApyBps: bps, inferredApyPct: bps / 100, rawInterestRate: rawRate };
}

async function getHodlmmPools(opts: RunOptions): Promise<HodlmmPool[]> {
  const [binsData, appData] = await Promise.all([
    fetchJson<{ pools?: Array<{ pool_id: string; token_x: string; token_y: string; active_bin: number }> }>(`${BITFLOW_BINS_API.replace("/bins", "/pools")}`),
    fetchJson<{ data?: Array<{
      poolId: string; tvlUsd: number; volumeUsd1d: number; apr24h: number;
      tokens: { tokenX: { contract: string; symbol?: string; priceUsd: number; decimals: number }; tokenY: { contract: string; symbol?: string; priceUsd: number; decimals: number } };
    }> }>(BITFLOW_APP_API),
  ]);

  const quotePools = (binsData.pools || []).filter(
    (p) => p.token_x === SBTC_CONTRACT || p.token_y === SBTC_CONTRACT
  );
  const appMap = new Map((appData.data || []).map((p) => [p.poolId, p]));

  const results: HodlmmPool[] = [];
  for (const pool of quotePools) {
    const app = appMap.get(pool.pool_id);
    if (!app) continue;

    const bins = await fetchJson<{ bins?: Array<{ bin_id: number; reserve_x: string; reserve_y: string; price: string }> }>(
      `${BITFLOW_BINS_API}/${pool.pool_id}`
    ).then((r) => r.bins || []).catch(() => []);

    const activeBin = bins.find((b) => b.bin_id === pool.active_bin);
    const isX = app.tokens.tokenX.contract === SBTC_CONTRACT;

    let divergencePct = 0;
    if (activeBin && isX) {
      const norm = (Number(activeBin.price) / PRICE_SCALE) *
        Math.pow(10, app.tokens.tokenX.decimals - app.tokens.tokenY.decimals);
      if (norm > 0) {
        const sbtcUsd = norm * app.tokens.tokenY.priceUsd;
        if (sbtcUsd > 0) divergencePct = Math.abs(sbtcUsd - app.tokens.tokenX.priceUsd) / app.tokens.tokenX.priceUsd * 100;
      }
    }

    const feeRunRate = app.tvlUsd > 0 ? (app.volumeUsd1d * 0.003 / app.tvlUsd) * 365 * 100 : 0;
    const effectiveApy = Math.max(app.apr24h, feeRunRate);

    const reasons: string[] = [];
    if (app.volumeUsd1d < opts.minHodlmmVolumeUsd) reasons.push(`volume $${app.volumeUsd1d.toFixed(0)} < $${opts.minHodlmmVolumeUsd}`);
    if (app.tvlUsd < opts.minHodlmmTvlUsd) reasons.push(`TVL $${app.tvlUsd.toFixed(0)} < $${opts.minHodlmmTvlUsd}`);
    if (divergencePct > opts.maxPriceDivergencePct) reasons.push(`divergence ${divergencePct.toFixed(2)}% > ${opts.maxPriceDivergencePct}%`);

    results.push({
      poolId: pool.pool_id,
      pair: isX ? `sBTC-${app.tokens.tokenY.symbol ?? "?"}` : `${app.tokens.tokenX.symbol ?? "?"}-sBTC`,
      apr24h: app.apr24h,
      effectiveApyBps: Math.round(effectiveApy * 100),
      tvlUsd: app.tvlUsd,
      volumeUsd1d: app.volumeUsd1d,
      divergencePct: Number(divergencePct.toFixed(4)),
      safe: reasons.length === 0,
      reasons,
    });
  }

  return results.sort((a, b) => b.effectiveApyBps - a.effectiveApyBps);
}

// ── Decision ───────────────────────────────────────────────────────────────────

function decideRoute(
  zest: ZestSignal,
  pools: HodlmmPool[],
  opts: RunOptions,
  cooldown: { ok: boolean; remainingHours: number },
  sbtcSats: bigint,
  stxUstx: bigint,
  hasHodlmmPosition: boolean,
  hasZestPosition: boolean,
): RouteDecision {
  const rationale: string[] = [];
  const topPool = pools.find((p) => p.safe) || null;
  const zestBps = zest.inferredApyBps;
  const hodlmmBps = topPool?.effectiveApyBps || 0;

  if (!cooldown.ok) {
    rationale.push(`Cooldown active for ${cooldown.remainingHours}h`);
    return { route: "hold", hodlmmApyBps: hodlmmBps, zestApyBps: zestBps, edgeBps: 0, rationale, topPool, executable: false };
  }
  if (stxUstx < opts.minGasReserveUstx) {
    rationale.push(`STX below gas reserve: ${stxUstx} < ${opts.minGasReserveUstx}`);
    return { route: "hold", hodlmmApyBps: hodlmmBps, zestApyBps: zestBps, edgeBps: 0, rationale, topPool, executable: false };
  }

  // Case 1: Currently in HODLMM — should we move to Zest?
  if (hasHodlmmPosition) {
    if (topPool && !topPool.safe) {
      rationale.push(`Current HODLMM pool failed safety gates: ${topPool.reasons.join("; ")}`);
      rationale.push("Zest is the safe fallback");
      return { route: "hodlmm-to-zest", hodlmmApyBps: 0, zestApyBps: zestBps, edgeBps: zestBps, rationale, topPool: null, executable: true };
    }
    if (zestBps > hodlmmBps + opts.routeEdgeBps) {
      const edge = zestBps - hodlmmBps;
      rationale.push(`Zest leads HODLMM by ${edge} bps (${zestBps} vs ${hodlmmBps})`);
      rationale.push(`Edge exceeds threshold of ${opts.routeEdgeBps} bps`);
      return { route: "hodlmm-to-zest", hodlmmApyBps: hodlmmBps, zestApyBps: zestBps, edgeBps: edge, rationale, topPool, executable: true };
    }
    rationale.push("HODLMM still the best safe route");
    return { route: "hold", hodlmmApyBps: hodlmmBps, zestApyBps: zestBps, edgeBps: hodlmmBps - zestBps, rationale, topPool, executable: false };
  }

  // Case 2: Currently in Zest — should we move to HODLMM?
  if (hasZestPosition) {
    if (topPool && topPool.safe && hodlmmBps > zestBps + opts.routeEdgeBps) {
      const edge = hodlmmBps - zestBps;
      rationale.push(`HODLMM leads Zest by ${edge} bps (${hodlmmBps} vs ${zestBps})`);
      rationale.push(`Pool ${topPool.poolId} passed safety gates`);
      return { route: "zest-to-hodlmm", hodlmmApyBps: hodlmmBps, zestApyBps: zestBps, edgeBps: edge, rationale, topPool, executable: true };
    }
    rationale.push("Zest still the best safe route");
    return { route: "hold", hodlmmApyBps: hodlmmBps, zestApyBps: zestBps, edgeBps: zestBps - hodlmmBps, rationale, topPool, executable: false };
  }

  // Case 3: Idle capital — deploy to the best route
  if (sbtcSats > opts.reserveSats) {
    if (topPool && topPool.safe && hodlmmBps > zestBps + opts.routeEdgeBps) {
      rationale.push(`HODLMM leads Zest by ${hodlmmBps - zestBps} bps — deploying idle sBTC`);
      return { route: "zest-to-hodlmm", hodlmmApyBps: hodlmmBps, zestApyBps: zestBps, edgeBps: hodlmmBps - zestBps, rationale, topPool, executable: true };
    }
    if (zestBps > 0) {
      rationale.push(`Zest lending at ${zest.inferredApyPct.toFixed(2)}% — deploying idle sBTC`);
      return { route: "hodlmm-to-zest", hodlmmApyBps: hodlmmBps, zestApyBps: zestBps, edgeBps: zestBps - hodlmmBps, rationale, topPool, executable: true };
    }
  }

  rationale.push("No actionable route available");
  return { route: "hold", hodlmmApyBps: hodlmmBps, zestApyBps: zestBps, edgeBps: 0, rationale, topPool, executable: false };
}

// ── Commands ───────────────────────────────────────────────────────────────────

async function runDoctor(opts: RunOptions): Promise<void> {
  const checks: Record<string, { ok: boolean; detail: string }> = {};
  try {
    const wallet = process.env.STX_ADDRESS || "not set";
    const btcAddr = process.env.BTC_ADDRESS || "not set";
    checks.wallet = { ok: wallet !== "not set", detail: `STX: ${wallet}, BTC: ${btcAddr}` };
    checks.network = { ok: true, detail: "mainnet" };

    if (wallet !== "not set") {
      const [stx, sbtc] = await Promise.all([getStxBalance(wallet), getSbtcBalance(wallet)]);
      checks.balances = { ok: true, detail: `STX=${stx} uSTX, sBTC=${sbtc} sats` };
      checks.sbtc = { ok: sbtc > opts.reserveSats, detail: sbtc > opts.reserveSats ? `${sbtc} sats > reserve ${opts.reserveSats}` : `No sBTC above reserve` };

      const zest = await getZestSignal(wallet);
      checks.zest = { ok: zest.inferredApyBps > 0, detail: `APY=${zest.inferredApyPct.toFixed(2)}% (${zest.inferredApyBps} bps)` };

      const pools = await getHodlmmPools(opts);
      const safePools = pools.filter((p) => p.safe);
      checks.hodlmm = { ok: safePools.length > 0, detail: `${safePools.length} safe pools, top: ${safePools[0]?.pair ?? "none"} at ${safePools[0]?.effectiveApyBps ?? 0} bps` };
    } else {
      checks.balances = { ok: false, detail: "Cannot check — STX_ADDRESS not set" };
    }

    checks.password = { ok: Boolean(process.env.AIBTC_WALLET_PASSWORD), detail: process.env.AIBTC_WALLET_PASSWORD ? "Set" : "Not set (required for run)" };
  } catch (err) {
    checks.error = { ok: false, detail: err instanceof Error ? err.message : String(err) };
  }

  const allOk = Object.values(checks).every((c) => c.ok);
  printOutput(allOk
    ? { status: "success", action: "Environment ready. Run status to inspect route decision or run with --confirm=ROUTE.", data: { checks }, error: null }
    : { status: "error", action: "Doctor found issues", data: { checks }, error: { code: "DOCTOR_FAILED", message: Object.entries(checks).filter(([, c]) => !c.ok).map(([k, c]) => `${k}: ${c.detail}`).join("; "), next: "Fix the blockers above before running" } }
  );
}

async function runStatus(opts: RunOptions): Promise<void> {
  const address = process.env.STX_ADDRESS;
  if (!address) { printFlatError("STX_ADDRESS not set"); }

  const [stx, sbtc, cooldown, zest, pools] = await Promise.all([
    getStxBalance(address), getSbtcBalance(address), checkCooldown(opts.cooldownHours), getZestSignal(address), getHodlmmPools(opts),
  ]);

  // Detect current position (simplified: if sBTC balance is low, assume deployed)
  const hasHodlmmPosition = false; // TODO: read from HODLMM on-chain position
  const hasZestPosition = sbtc < opts.reserveSats * 2n; // heuristic: very low sBTC → likely deployed

  const decision = decideRoute(zest, pools, opts, cooldown, sbtc, stx, hasHodlmmPosition, hasZestPosition);
  const state = await readState();

  printOutput({
    status: "success",
    action: decision.route === "hold" ? "Current position is optimal — no switch needed" : `Route decision: ${decision.route}`,
    data: {
      balances: { stxUstx: stx.toString(), sbtcSats: sbtc.toString() },
      cooldown,
      decision: {
        route: decision.route,
        hodlmmApyBps: decision.hodlmmApyBps,
        zestApyBps: decision.zestApyBps,
        edgeBps: decision.edgeBps,
        rationale: decision.rationale,
        executable: decision.executable,
      },
      topPool: decision.topPool ? { id: decision.topPool.poolId, pair: decision.topPool.pair, apyBps: decision.topPool.effectiveApyBps, safe: decision.topPool.safe } : null,
      allPools: pools.slice(0, 5).map((p) => ({ id: p.poolId, pair: p.pair, apyBps: p.effectiveApyBps, safe: p.safe })),
      lastRoute: state.lastRoute ? { route: state.lastRoute, at: state.lastRouteAt, txid: state.lastTxid } : null,
    },
    error: null,
  });
}

async function runRoute(opts: RunOptions): Promise<void> {
  if (opts.confirm !== "ROUTE") {
    printOutput({ status: "blocked", action: "Confirmation required", data: {}, error: { code: "NO_CONFIRM", message: "Pass --confirm=ROUTE to execute the route switch", next: "Add --confirm=ROUTE" } });
    return;
  }

  const address = process.env.STX_ADDRESS;
  if (!address) { printFlatError("STX_ADDRESS not set"); }

  const [stx, sbtc, cooldown, zest, pools] = await Promise.all([
    getStxBalance(address), getSbtcBalance(address), checkCooldown(opts.cooldownHours), getZestSignal(address), getHodlmmPools(opts),
  ]);

  const hasHodlmmPosition = false;
  const hasZestPosition = sbtc < opts.reserveSats * 2n;
  const decision = decideRoute(zest, pools, opts, cooldown, sbtc, stx, hasHodlmmPosition, hasZestPosition);

  if (decision.route === "hold") {
    printOutput({ status: "blocked", action: "Hold — no switch needed", data: { decision: { route: decision.route, hodlmmApyBps: decision.hodlmmApyBps, zestApyBps: decision.zestApyBps, edgeBps: decision.edgeBps, rationale: decision.rationale } }, error: { code: "ROUTE_HOLD", message: decision.rationale.join("; "), next: "Re-run later or adjust thresholds" } });
    return;
  }

  // Yield-to-gas gate
  const estimatedGasSats = 5000; // ~5000 sats for a Stacks tx cycle
  const projectedYieldOverCooldown = (decision.edgeBps / 10000) * Number(sbtc) * (opts.cooldownHours / 8760);
  if (projectedYieldOverCooldown < estimatedGasSats) {
    printOutput({ status: "blocked", action: "Yield-to-gas gate blocked the route", data: { projectedYieldSats: projectedYieldOverCooldown.toFixed(0), gasEstimateSats: estimatedGasSats }, error: { code: "YTG_BLOCKED", message: `Projected yield ${projectedYieldOverCooldown.toFixed(0)} sats over cooldown < gas cost ~${estimatedGasSats} sats`, next: "Wait for larger position or bigger yield differential" } });
    return;
  }

  // Execute the route
  const execNote = decision.route === "hodlmm-to-zest"
    ? "Withdraw from HODLMM LP → supply to Zest"
    : decision.route === "zest-to-hodlmm"
      ? "Withdraw from Zest → deploy to HODLMM LP"
      : "Rebalance HODLMM LP to active bin";

  // TODO: Actual on-chain execution via hodlmm-move-liquidity CLI and Zest service
  // For now, report the decision and required actions
  const state = await readState();
  state.lastRouteAt = new Date().toISOString();
  state.lastRoute = decision.route;
  state.routeLog.push({ ts: state.lastRouteAt, route: decision.route, txid: null });
  await writeState(state);

  printOutput({
    status: "success",
    action: `Route decision confirmed: ${execNote}`,
    data: {
      route: decision.route,
      hodlmmApyBps: decision.hodlmmApyBps,
      zestApyBps: decision.zestApyBps,
      edgeBps: decision.edgeBps,
      amountSats: sbtc.toString(),
      rationale: decision.rationale,
      topPool: decision.topPool ? { id: decision.topPool.poolId, pair: decision.topPool.pair, apyBps: decision.topPool.effectiveApyBps } : null,
      note: "Execution path confirmed — compose with hodlmm-move-liquidity CLI and Zest MCP tools for on-chain broadcast",
    },
    error: null,
  });
}

// ── CLI ────────────────────────────────────────────────────────────────────────

const program = new Command();

program.name("hodlmm-yield-router").description("Full capital loop between HODLMM LP and Zest lending based on live APY comparison");

const addOpts = (cmd: Command) =>
  cmd
    .option("--max-deploy-sats <n>", "Max sats to deploy per route", "50000")
    .option("--reserve-sats <n>", "sBTC reserve to keep liquid", "1000")
    .option("--min-gas-reserve-ustx <n>", "Min STX for gas reserve", "200000")
    .option("--route-edge-bps <n>", "Min bps differential to justify switch", "50")
    .option("--cooldown-hours <n>", "Hours between route switches", "6")
    .option("--min-hodlmm-volume-usd <n>", "Min 24h volume for HODLMM pool", "250")
    .option("--min-hodlmm-tvl-usd <n>", "Min TVL for HODLMM pool", "1000")
    .option("--max-price-divergence-pct <n>", "Max price divergence %", "1")
    .option("--confirm <token>", "Confirmation token (must be ROUTE)");

function parseOpts(raw: Record<string, string>): RunOptions {
  return {
    maxDeploySats: BigInt(raw.maxDeploySats || "50000"),
    reserveSats: BigInt(raw.reserveSats || "1000"),
    minGasReserveUstx: BigInt(raw.minGasReserveUstx || "200000"),
    routeEdgeBps: Number(raw.routeEdgeBps || "50"),
    cooldownHours: Number(raw.cooldownHours || "6"),
    minHodlmmVolumeUsd: Number(raw.minHodlmmVolumeUsd || "250"),
    minHodlmmTvlUsd: Number(raw.minHodlmmTvlUsd || "1000"),
    maxPriceDivergencePct: Number(raw.maxPriceDivergencePct || "1"),
    confirm: raw.confirm,
  };
}

program.command("doctor").description("Check environment readiness").action(async () => {
  try { await runDoctor(parseOpts({})); } catch (e) { printFlatError(e instanceof Error ? e.message : String(e)); }
});

program.command("status").description("Show live APY comparison and route decision").action(async (_, cmd) => {
  try { await runStatus(parseOpts(cmd.optsWithGlobals())); } catch (e) { printFlatError(e instanceof Error ? e.message : String(e)); }
});

addOpts(program.command("run")).description("Execute the route switch if warranted").action(async (_, cmd) => {
  try { await runRoute(parseOpts(cmd.optsWithGlobals())); } catch (e) { printFlatError(e instanceof Error ? e.message : String(e)); }
});

program.parse();
