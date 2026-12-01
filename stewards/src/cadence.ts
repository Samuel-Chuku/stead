// How often the long-running keeper reads each position. A position with something happening is read
// every pass; a quiet open one less often; a closed or empty one barely at all, until it changes.
// Any change seen (a transaction to relay, a nonce, an auction, a claim) makes it busy
// again at once and keeps it busy for a while, so a demo or test run stays as quick as before.
import type { Position } from "./types.js";

export type Tier = "busy" | "open" | "closed" | "parked";

/** A position that changed stays busy this long (every pass). */
export const ACTIVE_FOR_MS = 10 * 60_000;
/** Quiet positions (open or closed): their state is re-read this often, to see a new transaction. */
export const STATE_EVERY_MS = 15_000;
/** Quiet open positions: payouts, escrow, proofs and plain health checks this often. */
export const OPEN_WORK_EVERY_MS = 30_000;
/** Closed or empty positions: a payout check this often (a refund can still be queued). */
export const CLOSED_WORK_EVERY_MS = 5 * 60_000;
/** Testnet: a position with no event for this long (left open by an old demo run) is parked. */
export const PARK_AFTER_MS = 3 * 24 * 3600_000;
/** Parked positions: state every minute (a new transaction wakes it), work every 5 minutes. */
export const PARKED_STATE_EVERY_MS = 60_000;
export const PARKED_WORK_EVERY_MS = 5 * 60_000;

export function tierOf(p: Position, x: { now: number; activeAt?: number; inflight?: boolean; evidence?: boolean; lastEventAt?: number; parking?: boolean }): Tier {
  const busy =
    p.pending !== null ||
    p.active_auction !== null ||
    p.open_rescues.length > 0 ||
    !!x.inflight ||
    !!x.evidence ||
    (x.activeAt !== undefined && x.now - x.activeAt < ACTIVE_FOR_MS);
  if (busy) return "busy";
  // testnet only: nothing has happened on it for 3 days (its last event, from the chain)
  if (x.parking && x.lastEventAt !== undefined && x.now - x.lastEventAt >= PARK_AFTER_MS) return "parked";
  // empty on Aave by the contract's own last reading; a position never read stays open (it needs one)
  const h = p.health;
  if (h && BigInt(h.collateral_base) === 0n && BigInt(h.debt_base) === 0n) return "closed";
  return "open";
}

/** Whether to re-read the position's state this pass. */
export function stateDue(tier: Tier, lastReadAt: number | undefined, now: number): boolean {
  return tier === "busy" || lastReadAt === undefined || now - lastReadAt >= (tier === "parked" ? PARKED_STATE_EVERY_MS : STATE_EVERY_MS);
}

/** Whether to do the position's work (payouts, escrow, proofs, health) this pass. */
export function workDue(tier: Tier, lastWorkAt: number | undefined, now: number): boolean {
  if (tier === "busy" || lastWorkAt === undefined) return true;
  return now - lastWorkAt >= (tier === "open" ? OPEN_WORK_EVERY_MS : tier === "parked" ? PARKED_WORK_EVERY_MS : CLOSED_WORK_EVERY_MS);
}

/** Whether a fresh read differs from the last one in anything the keeper acts on. A new reading alone
 *  is not a change: the keeper asks for most of them itself (near the trigger every few minutes), and
 *  one that opens an auction shows up as the auction. */
export function changed(prev: Position | undefined, next: Position): boolean {
  if (!prev) return false;
  return (
    prev.next_nonce !== next.next_nonce ||
    (prev.pending === null) !== (next.pending === null) ||
    prev.pending?.tx?.nonce !== next.pending?.tx?.nonce ||
    !!prev.pending?.signed_raw !== !!next.pending?.signed_raw ||
    prev.active_auction !== next.active_auction ||
    prev.open_rescues.join(",") !== next.open_rescues.join(",")
  );
}

/** Verified readings for a position with an open rescue: every 30 s while something can happen, every
 *  10 minutes while a claim simply waits out its buy-back window. */
export const RESCUE_PROOF_BUSY_MS = 30_000;
export const CLAIM_QUIET_PROOF_MS = 10 * 60_000;
/** The last stretch of a buy-back window (and after it): settlement may start, it needs a fresh reading. */
export const WINDOW_END_SOON_NS = 5n * 60n * 1_000_000_000n;

export function rescueProofEvery(x: {
  /** States of this position's live rescues. */
  states: string[];
  /** Buy-back deadlines of its open claims (ns). */
  deadlinesNs: bigint[];
  nowNs: bigint;
  /** The position address holds collateral or debt tokens: a buy-back payment may have arrived. */
  paymentSeen: boolean;
  /** The plain health moved since the last proof (prices moving: early settlement or liquidation can come). */
  moving: boolean;
}): number {
  if (x.states.some((s) => s === "auction" || s === "top_up_pending" || s === "settling")) return RESCUE_PROOF_BUSY_MS;
  if (x.paymentSeen || x.moving) return RESCUE_PROOF_BUSY_MS;
  if (x.deadlinesNs.some((d) => d - x.nowNs <= WINDOW_END_SOON_NS)) return RESCUE_PROOF_BUSY_MS;
  return CLAIM_QUIET_PROOF_MS;
}

/** The plain health moved at least 0.5 % from where the last proof found it (or was never proven). */
export function healthMoved(now: bigint, atLastProof: bigint | undefined): boolean {
  if (atLastProof === undefined || atLastProof === 0n) return true;
  const d = now > atLastProof ? now - atLastProof : atLastProof - now;
  return d * 10_000n >= atLastProof * 50n;
}
