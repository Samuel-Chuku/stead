// Keeping a steward's ETH where rescues happen, between rescues (testnet, through Tidepool). A buy-back
// pays the steward in WETH, so first a chain under its floor unwraps the WETH it holds there back to
// ETH (on that chain, no venue). After a top-up a chain can still run low while another holds plenty; every 10 minutes, and only while none of its
// markets has a rescue going, the steward moves up to 0.006 ETH from its richest chain to one under its
// floor, to its own home on the same address. It never runs during a rescue and bids never count money
// that is still moving, so the venue being slow or down can't cost a rescue.
import { GAS_RESERVE, spendable, assetByKey, type AssetKey, type Inventory, type TreasuryChain } from "./treasury.js";
import { executeMove, type Limits, type MoveDeps, type MoveRecord, type Who } from "./mover.js";
import { TIDEPOOL_MAX_OUT } from "./venue.js";
import type { Timings } from "./timings.js";
import type { ReportMove } from "./swarm.js";

export interface RebalanceCfg {
  /** The chains the steward serves (its markets' chains). */
  chains: TreasuryChain[];
  /** Spendable ETH each chain should keep (the gas reserve is on top). */
  floor: bigint;
  /** Smallest move worth making. */
  minMove: bigint;
  /** Largest move, as delivered (under Tidepool's per-swap cap on what is sent). */
  maxMove: bigint;
  network: "mainnet" | "testnet";
}

/** The largest move asks for 0.0058 ETH delivered: Tidepool's 0.006 cap applies to what is sent, and
 *  sending pays the venue's cost (about 1.3 %) on top of what arrives. */
export const DEFAULT_REBALANCE = { floor: 20_000_000_000_000_000n, minMove: 1_000_000_000_000_000n, maxMove: TIDEPOOL_MAX_OUT };

export interface RebalanceMove {
  from: AssetKey;
  to: AssetKey;
  amountOut: bigint;
  why: string;
}

const fmtEth = (u: bigint) => (Number(u) / 1e18).toFixed(4);

/** The one move that helps most, or null. Pure. Native ETH only: the low chain is the one with the least
 *  spendable ETH under the floor; the source is the richest chain, which stays at or above the floor
 *  after paying the move and its cost (5 % kept back for the quote's slippage room). */
export function rebalancePlan(inv: Inventory, c: RebalanceCfg): RebalanceMove | null {
  const sp = c.chains
    .filter((ch) => !inv.unread.includes(ch))
    .map((ch) => {
      const a = assetByKey(`${ch}:ETH`, c.network);
      return a ? { ch, units: spendable(a, inv.units[a.key] ?? 0n) } : null;
    })
    .filter((x): x is { ch: TreasuryChain; units: bigint } => !!x);
  if (sp.length < 2) return null;
  const low = [...sp].sort((a, b) => (a.units < b.units ? -1 : 1))[0];
  const rich = [...sp].sort((a, b) => (a.units > b.units ? -1 : 1))[0];
  if (low.ch === rich.ch || low.units >= c.floor || rich.units <= c.floor) return null;
  const room = ((rich.units - c.floor) * 95n) / 100n;
  const want = c.floor - low.units;
  let amount = want < room ? want : room;
  if (amount > c.maxMove) amount = c.maxMove;
  if (amount < c.minMove) return null;
  return { from: `${rich.ch}:ETH` as AssetKey, to: `${low.ch}:ETH` as AssetKey, amountOut: amount, why: `${low.ch} holds ${fmtEth(low.units)} ETH, under its ${fmtEth(c.floor)} floor; ${rich.ch} holds ${fmtEth(rich.units)}` };
}

/** WETH to unwrap on a chain under its floor: what brings its ETH back to the floor, at most what it holds.
 *  The chain with the least ETH first; null when no low chain holds WETH. Pure. */
export function unwrapPlan(inv: Inventory, c: RebalanceCfg): { chain: TreasuryChain; units: bigint } | null {
  const low = c.chains
    .filter((ch) => !inv.unread.includes(ch))
    .map((ch) => {
      const a = assetByKey(`${ch}:ETH`, c.network);
      return { ch, raw: a ? (inv.units[a.key] ?? 0n) : 0n, eth: a ? spendable(a, inv.units[a.key] ?? 0n) : 0n, weth: inv.units[`${ch}:WETH` as AssetKey] ?? 0n };
    })
    // an unwrap pays gas: a chain without its gas reserve waits for a move to bring ETH first
    .filter((x) => x.eth < c.floor && x.weth > 0n && x.raw >= GAS_RESERVE[x.ch])
    .sort((a, b) => (a.eth < b.eth ? -1 : 1))[0];
  if (!low) return null;
  const want = c.floor - low.eth;
  const units = want < low.weth ? want : low.weth;
  return units >= c.minMove || units === low.weth ? { chain: low.ch, units } : null;
}

export interface RebalanceDeps {
  readInventory(): Promise<Inventory>;
  move: MoveDeps;
  log(line: string): void;
}

/** What one call did. */
export type RebalanceOutcome = { did: "skip"; why: string } | { did: "unwrap"; chain: TreasuryChain; units: bigint; tx: string } | { did: "move"; plan: RebalanceMove; record: MoveRecord } | { did: "wait"; record: MoveRecord };

const PREFIX = "rebalance:";
const UNSETTLED = new Set(["quoted", "deposited", "timeout"]);

/** The rebalancer: at most one run at a time, one every `everyMs`, never while busy; three failures in a
 *  row stop it for `coolMs` (no quotes are asked meanwhile). A move that deposited but wasn't delivered
 *  is waited on, never sent again, before any new one. */
export class Rebalancer {
  private lastAt = -Infinity;
  private fails = 0;
  private openUntil = 0;
  private running = false;
  constructor(
    private who: Who,
    private deps: RebalanceDeps,
    private c: RebalanceCfg,
    private limits: Limits,
    private everyMs = 10 * 60_000,
    private coolMs = 10 * 60_000,
    private budgetMs = 5 * 60_000,
    /** The steward's timings: each delivery is recorded, so its bids learn how long a move really takes. */
    private timings?: Timings,
  ) {}

  async maybe(now: number, busy: boolean): Promise<RebalanceOutcome> {
    if (this.running) return { did: "skip", why: "a run is going" };
    if (busy) return { did: "skip", why: "a rescue is going on one of its markets" };
    if (now < this.openUntil) return { did: "skip", why: "paused after three failures" };
    if (now - this.lastAt < this.everyMs) return { did: "skip", why: "not due" };
    this.lastAt = now;
    this.running = true;
    try {
      const mine = (this.deps.move.log.all?.() ?? []).filter((r) => r.key.startsWith(PREFIX));
      // stopped between quoting and recording a deposit: a deposit may be out there; a person checks
      // that deposit address before the rebalancer moves anything again
      const parked = mine.find((r) => r.state === "refused" && r.note?.startsWith("stopped after quoting"));
      if (parked) return { did: "skip", why: `needs a person: ${parked.note}` };
      // a move still unsettled is waited on (same key: executeMove never deposits twice)
      const open = mine.filter((r) => UNSETTLED.has(r.state));
      if (open.length) {
        const r = open[open.length - 1];
        const record = await executeMove({ key: r.key, from: r.from, to: r.to, amountOut: BigInt(r.amountOut), budgetMs: this.budgetMs }, this.who, this.deps.move, this.limits, this.timings);
        this.count(record, now);
        return { did: "wait", record };
      }
      const inv = await this.deps.readInventory();
      // WETH from buy-backs first: unwrapping on its own chain costs only gas
      const uw = unwrapPlan(inv, this.c);
      if (uw) {
        const tx = await this.deps.move.unwrap(uw.chain, uw.units);
        return { did: "unwrap", chain: uw.chain, units: uw.units, tx };
      }
      const plan = rebalancePlan(inv, this.c);
      if (!plan) return { did: "skip", why: "every chain is at or above its floor" };
      const key = `${PREFIX}${plan.from}>${plan.to}:${Math.floor(now / this.everyMs)}`;
      const record = await executeMove({ key, from: plan.from, to: plan.to, amountOut: plan.amountOut, budgetMs: this.budgetMs }, this.who, this.deps.move, this.limits, this.timings);
      this.count(record, now);
      return { did: "move", plan, record };
    } finally {
      this.running = false;
    }
  }

  /** Its latest moves that sent something, newest first, as the status report carries them. */
  recent(n = 3): ReportMove[] {
    return (this.deps.move.log.all?.() ?? [])
      .filter((r) => r.key.startsWith(PREFIX) && r.depositTx && ["delivered", "deposited", "timeout", "refunded", "failed"].includes(r.state))
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(0, n)
      .map((r) => ({ at: Date.parse(r.at), from: r.from, to: r.to, out: r.amountOut, state: r.state as ReportMove["state"], dep: r.depositTx, ...(r.deliveryTxs?.length ? { del: r.deliveryTxs.slice(0, 3) } : {}), ...(r.deliverMs !== undefined ? { ms: Math.round(r.deliverMs) } : {}) }));
  }

  private count(r: MoveRecord, now: number) {
    if (r.state === "delivered") this.fails = 0;
    else if (r.state === "failed" || r.state === "refunded" || r.state === "refused") {
      if (++this.fails >= 3) {
        this.openUntil = now + this.coolMs;
        this.fails = 0;
      }
    }
  }
}
