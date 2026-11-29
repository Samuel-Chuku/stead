// The replay's pacing: the auction at 1×, waits faster, and an auction whose close transaction landed
// long after its window skips the idle stretch instead of playing it in real time.
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import type { RescueLog } from "../src/rescuelog.js";
import { FAST, SKIP_S, paceOf } from "../../web/src/board/pace.js";

const ev = (t: number, kind: string, x: object = {}) => ({ t, kind, ...x });
const log = (closeAt: number) =>
  ({
    events: [
      ev(0, "AUCTION_OPEN", { durationS: 120 }),
      ev(5.7, "BIDDING", { steward: "swift" }),
      ev(7.1, "BID", { steward: "swift" }),
      ev(37.7, "BID", { steward: "patient" }),
      ev(closeAt, "AUCTION_CLOSE", { winners: [] }),
      ev(closeAt + 14, "TOPUP_SENT", { steward: "swift" }),
      ev(closeAt + 75, "TOPUP_CONFIRMED"),
    ],
  }) as unknown as RescueLog;

/** Seconds of watching from a to b at the pace given (small steps, like the frame loop). */
function watch(p: ReturnType<typeof paceOf>, a: number, b: number) {
  let t = a, s = 0;
  while (t < b) { t += 0.05 * p.speed(t); s += 0.05; }
  return s;
}

describe("replay pacing", () => {
  it("a late close (rescue 89: last bid at 38 s, close at 784 s) skips to the close in a few seconds", () => {
    const p = paceOf(log(783.7));
    expect(p.speed(20)).toBe(1); // the bids play in real time
    expect(p.speed(400)).toBeGreaterThan(100);
    expect(p.label(400)).toMatch(/skipping 12 min to the close/);
    expect(p.speed(783)).toBe(1); // the close itself at 1×
    const s = watch(p, 0, 790);
    expect(s).toBeLessThan(44 + SKIP_S + 10);
  });
  it("an on-time close keeps the whole window at 1×", () => {
    const p = paceOf(log(121));
    for (const t of [0, 60, 100, 121]) expect(p.speed(t)).toBe(1);
    expect(p.speed(200)).toBe(FAST);
    expect(p.label(200)).toBe(`×${FAST} through the waits`);
  });
  it("no shipped replay is skipped (their closes were on time)", () => {
    const dir = new URL("../../web/public/replays/", import.meta.url);
    for (const f of readdirSync(dir).filter((f) => /rescue-\d+\.json$/.test(f))) {
      const l: RescueLog = JSON.parse(readFileSync(new URL(f, dir), "utf8"));
      const p = paceOf(l);
      for (const e of l.events) expect(p.label(e.t), f).not.toMatch(/skipping/);
    }
  });
});
