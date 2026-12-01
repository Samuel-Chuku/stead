import { describe, it, expect } from "vitest";
import { tierOf, stateDue, workDue, changed, ACTIVE_FOR_MS, STATE_EVERY_MS, OPEN_WORK_EVERY_MS, CLOSED_WORK_EVERY_MS } from "../src/cadence.js";
import type { Position } from "../src/types.js";

const health = (coll: string, debt: string, at = "1") => ({ hf_wad: "0", collateral_base: coll, debt_base: debt, collateral_price_base: "1", debt_price_base: "1", block: 1, at_ns: at, source: "verified" });
const pos = (o: Partial<Position> = {}): Position => ({
  id: 1, owner: "b", market_id: 0, path: "p", evm_address: "0x1", payout: "0x2", next_nonce: 3, pending: null,
  health: health("1000", "500"), active_auction: null, open_rescues: [], premium_cap_base: "0", premium_used_base: "0", ...o,
});
const pending = { tx: { chain_id: 1, nonce: 3, to: "0x", data: "0x" }, kind: {} as any, signed_at: "0", signed_raw: "0xab", signing: false, ever_signed: true };
const T = 1_000_000_000;

describe("keeper cadence", () => {
  it("reads a position with anything happening every pass", () => {
    expect(tierOf(pos({ pending: pending as any }), { now: T })).toBe("busy");
    expect(tierOf(pos({ active_auction: 7 }), { now: T })).toBe("busy");
    expect(tierOf(pos({ open_rescues: [4] }), { now: T })).toBe("busy");
    expect(tierOf(pos(), { now: T, inflight: true })).toBe("busy");
    expect(tierOf(pos(), { now: T, evidence: true })).toBe("busy");
    expect(stateDue("busy", T, T)).toBe(true);
    expect(workDue("busy", T, T)).toBe(true);
  });
  it("keeps a position that just changed busy for 10 minutes (a demo or test run stays quick)", () => {
    expect(tierOf(pos(), { now: T, activeAt: T - ACTIVE_FOR_MS + 1 })).toBe("busy");
    expect(tierOf(pos(), { now: T, activeAt: T - ACTIVE_FOR_MS })).toBe("open");
    expect(tierOf(pos({ health: health("0", "0") }), { now: T, activeAt: T - 1000 })).toBe("busy");
  });
  it("calls a position empty on Aave by its last reading closed, and one never read open", () => {
    expect(tierOf(pos({ health: health("0", "0") }), { now: T })).toBe("closed");
    expect(tierOf(pos({ health: null }), { now: T })).toBe("open");
    expect(tierOf(pos({ health: health("0", "5") }), { now: T })).toBe("open");
  });
  it("re-reads a quiet position's state every 15 s, so a new transaction is seen within that", () => {
    for (const t of ["open", "closed"] as const) {
      expect(stateDue(t, T, T + STATE_EVERY_MS - 1)).toBe(false);
      expect(stateDue(t, T, T + STATE_EVERY_MS)).toBe(true);
      expect(stateDue(t, undefined, T)).toBe(true);
    }
  });
  it("does a quiet open position's work every 30 s and a closed one's payout check every 5 min", () => {
    expect(workDue("open", T, T + OPEN_WORK_EVERY_MS - 1)).toBe(false);
    expect(workDue("open", T, T + OPEN_WORK_EVERY_MS)).toBe(true);
    expect(workDue("closed", T, T + OPEN_WORK_EVERY_MS)).toBe(false);
    expect(workDue("closed", T, T + CLOSED_WORK_EVERY_MS)).toBe(true);
    expect(workDue("closed", undefined, T)).toBe(true);
  });
  it("sees as a change anything the keeper acts on, and nothing else", () => {
    const a = pos();
    expect(changed(undefined, a)).toBe(false);
    expect(changed(a, pos())).toBe(false);
    expect(changed(a, pos({ pending: pending as any }))).toBe(true);
    expect(changed(a, pos({ next_nonce: 4 }))).toBe(true);
    expect(changed(a, pos({ active_auction: 2 }))).toBe(true);
    expect(changed(a, pos({ open_rescues: [9] }))).toBe(true);
    // a new reading alone is not activity (the keeper asks for most of them itself)
    expect(changed(a, pos({ health: health("1000", "500", "2") }))).toBe(false);
    expect(changed(pos({ pending: pending as any }), pos({ pending: { ...pending, signed_raw: null } as any }))).toBe(true);
  });
});

describe("parked tier (testnet positions nothing has touched for 3 days)", () => {
  const DAY = 24 * 3600_000;
  it("parks a quiet position whose last event is 3 days old, on testnet only", async () => {
    const { PARK_AFTER_MS } = await import("../src/cadence.js");
    expect(tierOf(pos(), { now: T, lastEventAt: T - PARK_AFTER_MS, parking: true })).toBe("parked");
    expect(tierOf(pos({ health: health("0", "0") }), { now: T, lastEventAt: T - 4 * DAY, parking: true })).toBe("parked");
    expect(tierOf(pos(), { now: T, lastEventAt: T - PARK_AFTER_MS + 1, parking: true })).toBe("open");
    expect(tierOf(pos(), { now: T, lastEventAt: T - 10 * DAY, parking: false })).toBe("open"); // mainnet: never parked
    expect(tierOf(pos(), { now: T, parking: true })).toBe("open"); // no event known: never parked
  });
  it("never parks a position with anything happening or one that just changed", () => {
    const old = { now: T, lastEventAt: T - 10 * DAY, parking: true };
    expect(tierOf(pos({ pending: pending as any }), old)).toBe("busy");
    expect(tierOf(pos({ open_rescues: [1] }), old)).toBe("busy");
    expect(tierOf(pos(), { ...old, activeAt: T - 1000 })).toBe("busy");
  });
  it("reads a parked position's state every minute and does its work every 5 minutes", async () => {
    const { PARKED_STATE_EVERY_MS, PARKED_WORK_EVERY_MS } = await import("../src/cadence.js");
    expect(stateDue("parked", T, T + PARKED_STATE_EVERY_MS - 1)).toBe(false);
    expect(stateDue("parked", T, T + PARKED_STATE_EVERY_MS)).toBe(true);
    expect(workDue("parked", T, T + PARKED_WORK_EVERY_MS - 1)).toBe(false);
    expect(workDue("parked", T, T + PARKED_WORK_EVERY_MS)).toBe(true);
  });
});
