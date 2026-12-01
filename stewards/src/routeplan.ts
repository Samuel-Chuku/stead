// How a steward covers a need (X of a token on a chain, before a deadline) from what it holds. Pure: no
// network; quotes and timings are passed in. Order of preference: what it already holds there; a
// wrap/unwrap on that chain; a NEAR Intents move from its cheapest holding that arrives in time; two
// holdings together when one is short. A holding with no route of its own is tried as ETH after an
// unwrap on its own chain (1Click has no route for Base WETH → Arbitrum ETH; Base ETH works).
import { spendable, type Asset, type AssetKey, type Inventory, type TreasuryChain } from "./treasury.js";
import type { Quote } from "./quoter.js";

export interface Need {
  /** Assets that meet the need on the target chain; moves deliver the first one. */
  accept: AssetKey[];
  units: bigint;
  /** Time until the deadline (ms). */
  timeLeftMs: number;
}

/** The time model (ms), from measured timings. */
export interface TimeModel {
  sign(chain: TreasuryChain): number; // an MPC-signed transaction on that chain, sent and mined
  deliver(from: AssetKey, to: AssetKey, quoteSeconds: number): number; // NEAR Intents delivery
  aiReserve: number; // the AI call before acting (0 when off)
  marginMs: number; // kept free before the deadline
  finalStep: number; // the steward's own action after the funds are there (e.g. the top-up)
}

export interface Source {
  asset: Asset;
  /** unwrap WETH to ETH on its own chain first, then move the ETH */
  via?: "unwrap";
}

export type Step =
  | { do: "use"; asset: AssetKey; units: bigint }
  | { do: "unwrap" | "wrap"; chain: TreasuryChain; units: bigint }
  | { do: "move"; from: AssetKey; via?: "unwrap"; to: AssetKey; amountIn: bigint; amountOut: bigint; costBps: number; usd: number; seconds: number };

export interface Plan {
  kind: "have" | "convert" | "move" | "move2";
  steps: Step[];
  /** units of the need covered */
  covers: bigint;
  costBps: number;
  /** estimated time until the steward can act, AI reserve included (ms) */
  ms: number;
  feasible: boolean;
  why: string;
}

const chainOf = (k: AssetKey) => k.split(":")[0] as TreasuryChain;
const symOf = (k: AssetKey) => k.split(":")[1];
const pairKey = (chain: TreasuryChain, sym: string) => `${chain}:${sym === "ETH" ? "WETH" : "ETH"}` as AssetKey;

/** The sources worth quoting for `need`: every holding not already accepted, plus ETH-after-unwrap for
 *  WETH holdings off the target chain. */
export function candidates(need: Need, inv: Inventory, assets: readonly Asset[]): Source[] {
  const target = chainOf(need.accept[0]);
  const out: Source[] = [];
  for (const x of assets) {
    const held = sp(inv, assets, x.key);
    if (held <= 0n || need.accept.includes(x.key) || inv.unread.includes(x.chain)) continue;
    if (x.chain === target && (x.symbol === "ETH" || x.symbol === "WETH") && need.accept.includes(pairKey(target, x.symbol))) continue; // a wrap/unwrap, not a move
    out.push({ asset: x });
    if (x.symbol === "WETH" && x.chain !== target && x.kind === "erc20") {
      const eth = assets.find((y) => y.chain === x.chain && y.symbol === "ETH");
      if (eth) out.push({ asset: eth, via: "unwrap" });
    }
  }
  return out;
}

const srcKey = (s: Source) => `${s.asset.key}${s.via ? "+unwrap" : ""}`;
export const sourceKey = srcKey;

/** What can be spent of a holding (a native coin keeps its chain's gas reserve). */
function sp(inv: Inventory, assets: readonly Asset[], k: AssetKey): bigint {
  const u = inv.units[k] ?? 0n;
  const a = assets.find((x) => x.key === k);
  return a ? spendable(a, u) : u;
}

/** What a source can deliver: all of the quote if it holds enough, else its share in proportion. */
function deliverable(s: Source, q: Quote, inv: Inventory, assets: readonly Asset[]): { inUnits: bigint; outUnits: bigint } {
  const holdKey = s.via === "unwrap" ? (`${s.asset.chain}:WETH` as AssetKey) : s.asset.key;
  const held = sp(inv, assets, holdKey) + (s.via === "unwrap" ? sp(inv, assets, s.asset.key) : 0n);
  if (held >= q.amountIn) return { inUnits: q.amountIn, outUnits: q.amountOut };
  return { inUnits: held, outUnits: q.amountIn > 0n ? (held * q.amountOut) / q.amountIn : 0n };
}

/** Every way to cover `need`, best first. `quotes` are keyed by `sourceKey` and asked for the shortfall. */
export function plan(need: Need, inv: Inventory, quotes: Map<string, Quote>, sources: Source[], t: TimeModel, assets: readonly Asset[]): Plan[] {
  const target = chainOf(need.accept[0]);
  const budget = need.timeLeftMs - t.marginMs;
  const done = (ms: number) => t.aiReserve + ms + t.finalStep;
  const plans: Plan[] = [];
  if (inv.unread.includes(target)) return [{ kind: "have", steps: [], covers: 0n, costBps: 0, ms: 0, feasible: false, why: `${target} balances unread` }];

  // 1. already there
  const have = need.accept.reduce((s, k) => s + sp(inv, assets, k), 0n);
  if (have >= need.units) {
    const ms = done(0);
    return [{ kind: "have", steps: need.accept.filter((k) => sp(inv, assets, k) > 0n).map((k) => ({ do: "use", asset: k, units: sp(inv, assets, k) })), covers: need.units, costBps: 0, ms, feasible: ms <= budget, why: `holds ${need.units} on ${target} already` }];
  }
  // 2. the other half of the ETH/WETH pair on the target chain
  let local = have;
  const steps0: Step[] = have > 0n ? need.accept.filter((k) => sp(inv, assets, k) > 0n).map((k) => ({ do: "use", asset: k, units: sp(inv, assets, k) })) : [];
  let convertMs = 0;
  const accSym = symOf(need.accept[0]);
  if (accSym === "ETH" || accSym === "WETH") {
    const other = pairKey(target, accSym);
    const o = need.accept.includes(other) ? 0n : sp(inv, assets, other);
    if (o > 0n) {
      const use = o < need.units - local ? o : need.units - local;
      steps0.push({ do: accSym === "ETH" ? "unwrap" : "wrap", chain: target, units: use });
      local += use;
      convertMs = t.sign(target);
      if (local >= need.units) {
        const ms = done(convertMs);
        return [{ kind: "convert", steps: steps0, covers: need.units, costBps: 0, ms, feasible: ms <= budget, why: `${accSym === "ETH" ? "unwraps" : "wraps"} on ${target}` }];
      }
    }
  }
  // 3. moves through NEAR Intents for the shortfall
  const short = need.units - local;
  const moves = sources
    .map((s) => {
      const q = quotes.get(srcKey(s));
      if (!q) return null;
      const d = deliverable(s, q, inv, assets);
      if (d.outUnits <= 0n) return null;
      const ms = (s.via ? t.sign(s.asset.chain) : 0) + t.sign(s.asset.chain) + t.deliver(s.asset.key, need.accept[0], q.seconds);
      const out = d.outUnits < short ? d.outUnits : short; // bring only what is missing
      const inUnits = d.outUnits > 0n ? (d.inUnits * out + d.outUnits - 1n) / d.outUnits : 0n;
      const step: Step = { do: "move", from: s.asset.key, via: s.via, to: need.accept[0], amountIn: inUnits, amountOut: out, costBps: q.costBps, usd: q.amountInUsd * (Number(inUnits) / Number(q.amountIn || 1n)), seconds: q.seconds };
      return { s, step, out: d.outUnits, ms: Math.max(ms, convertMs), cost: q.costBps };
    })
    .filter((m): m is NonNullable<typeof m> => !!m)
    .sort((x, y) => x.cost - y.cost || x.ms - y.ms);

  for (const m of moves) {
    const covers = local + (m.out < short ? m.out : short);
    const ms = done(m.ms);
    plans.push({ kind: "move", steps: [...steps0, m.step], covers, costBps: m.cost, ms, feasible: ms <= budget && covers >= need.units, why: `${m.s.via ? "unwrap, then " : ""}${m.s.asset.key} → ${need.accept[0]} via NEAR Intents (${m.cost.toFixed(0)} bps, ~${Math.round(m.ms / 1000)} s)` });
  }
  // 4. two holdings together when no single one covers it in time
  if (!plans.some((p) => p.feasible)) {
    const inTime = moves.filter((m) => done(m.ms) <= budget);
    for (let i = 0; i < inTime.length; i++)
      for (let j = i + 1; j < inTime.length; j++) {
        const [x, y] = [inTime[i], inTime[j]];
        if (x.s.asset.key === y.s.asset.key) continue;
        const out = x.out + y.out;
        if (local + out < need.units) continue;
        const ms = done(Math.max(x.ms, y.ms)); // deposits run in parallel
        const cost = (x.cost * Number(x.out) + y.cost * Number(y.out)) / Number(out);
        const rest = short - x.out;
        const yStep = y.step.do === "move" && rest < y.out ? { ...y.step, amountOut: rest, amountIn: (y.step.amountIn * rest + y.out - 1n) / y.out } : y.step;
        plans.push({ kind: "move2", steps: [...steps0, x.step, yStep], covers: need.units, costBps: cost, ms, feasible: true, why: `${x.s.asset.key} + ${y.s.asset.key} → ${need.accept[0]} (${cost.toFixed(0)} bps, ~${Math.round(Math.max(x.ms, y.ms) / 1000)} s)` });
        break;
      }
  }
  if (!plans.length) plans.push({ kind: "move", steps: steps0, covers: local, costBps: 0, ms: done(convertMs), feasible: false, why: "no holding has a route in time" });
  return plans.sort((p, q) => Number(q.feasible) - Number(p.feasible) || Number(q.covers - p.covers) || p.costBps - q.costBps || p.ms - q.ms);
}

/** The most the steward can bring for this need in time: what it holds there plus what its feasible
 *  routes deliver (quotes asked for the full cap), never above `cap`. */
export function capacity(need: Need, inv: Inventory, quotes: Map<string, Quote>, sources: Source[], t: TimeModel, assets: readonly Asset[], cap?: bigint): bigint {
  const target = chainOf(need.accept[0]);
  if (inv.unread.includes(target)) return 0n;
  let total = need.accept.reduce((s, k) => s + sp(inv, assets, k), 0n);
  const sym = symOf(need.accept[0]);
  if ((sym === "ETH" || sym === "WETH") && !need.accept.includes(pairKey(target, sym))) total += sp(inv, assets, pairKey(target, sym));
  const budget = need.timeLeftMs - t.marginMs;
  // a chain's ETH and WETH are one pot (an unwrap route spends both): each pot counts once, by its best
  // route in time; other tokens are their own pots
  const best = new Map<string, bigint>();
  for (const s of sources) {
    const q = quotes.get(srcKey(s));
    if (!q) continue;
    const ms = t.aiReserve + (s.via ? t.sign(s.asset.chain) : 0) + t.sign(s.asset.chain) + t.deliver(s.asset.key, need.accept[0], q.seconds) + t.finalStep;
    if (ms > budget) continue;
    const pot = s.asset.symbol === "ETH" || s.asset.symbol === "WETH" ? `${s.asset.chain}:eth` : s.asset.key;
    const d = deliverable(s, q, inv, assets).outUnits;
    if (d > (best.get(pot) ?? 0n)) best.set(pot, d);
  }
  for (const d of best.values()) total += d;
  return cap !== undefined && total > cap ? cap : total;
}
