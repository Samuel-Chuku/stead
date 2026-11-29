// How fast a replay plays at each moment of its log: the auction at 1×, the top-up in flight at 3×,
// every other wait at 8×. When the auction closes well after its window (the close transaction was
// late), the stretch between the last bid and the close is skipped in a few seconds instead.
import type { RescueLog } from "../../../stewards/src/rescuelog";

export const FAST = 8; // the waits (proofs, blocks, the buy-back window)
export const FLIGHT = 3; // the top-up in flight (supply sent → proven): slow enough to watch the column drain
export const SKIP_S = 4; // a late close's idle stretch plays in about this many seconds
const LATE_S = 10; // a close this long after the window counts as late

export type Pace = { speed: (t: number) => number; label: (t: number) => string };

export function paceOf(log: RescueLog): Pace {
  const at = (k: string) => log.events.find((e) => e.kind === k)?.t;
  const open = log.events.find((e) => e.kind === "AUCTION_OPEN") as Extract<RescueLog["events"][number], { kind: "AUCTION_OPEN" }> | undefined;
  const close = at("AUCTION_CLOSE");
  const live0 = (open?.t ?? 0) - 2, live1 = (close ?? open?.t ?? 0) + 4;
  const sent = at("TOPUP_SENT"), proven = at("TOPUP_CONFIRMED");
  // a late close: real time until just after the last bid, then skip to just before the close
  let skip: [number, number] | undefined;
  if (open && close !== undefined && close > open.t + (open.durationS ?? 0) + LATE_S) {
    const lastBid = Math.max(open.t, ...log.events.filter((e) => (e.kind === "BID" || e.kind === "BIDDING") && e.t <= close).map((e) => e.t));
    const a = Math.max(lastBid + 6, open.t + 2), b = close - 2;
    if (b - a > SKIP_S * FAST) skip = [a, b];
  }
  const skipSpeed = skip ? (skip[1] - skip[0]) / SKIP_S : FAST;
  const speed = (x: number) =>
    skip && x >= skip[0] && x < skip[1] ? skipSpeed
    : x >= live0 && x <= live1 ? 1
    : sent !== undefined && proven !== undefined && x >= sent - 1 && x <= proven + 1 ? FLIGHT
    : FAST;
  const label = (x: number) =>
    skip && x >= skip[0] && x < skip[1] ? `Bidding over · skipping ${Math.round((skip[1] - skip[0]) / 60)} min to the close`
    : speed(x) === FLIGHT ? `×${FLIGHT} while the top-up flows in`
    : `×${FAST} through the waits`;
  return { speed, label };
}
