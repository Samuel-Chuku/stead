// The health watcher's rules: what raises an alert, what clears it, and the site's one line.
import { describe, expect, it } from "vitest";
import { alertsFrom, diffAlerts, summaryLine, STUCK_MS, type HealthReads } from "../src/health.js";

const E18 = 10n ** 18n, NEAR = 10n ** 24n;
const quiet = (): HealthReads => ({
  eth: [{ name: "demo reserve", chain: "base-sepolia", wei: E18, floorWei: E18 / 4n }],
  near: [{ account: "reporter.steadfi.testnet", yocto: 30n * NEAR, floorYocto: 15n * NEAR }],
  runners: [{ chain: "base-sepolia", status: { paused: false, slots: [{ run: null }, { run: null }] } }],
  outlayer: [{ reporter: "reporter.steadfi.testnet", recent: [true, true, false, true] }],
});
const NOW = 2_000_000_000_000;

describe("health alerts", () => {
  it("raises nothing when everything is above its floor and running", () => {
    expect(alertsFrom(quiet(), NOW)).toEqual([]);
  });
  it("a reserve or a reporter under its floor, or unreadable, is a warning", () => {
    const r = quiet();
    r.eth[0].wei = E18 / 10n;
    r.near[0].yocto = null;
    expect(alertsFrom(r, NOW).map((a) => a.key)).toEqual(["eth:base-sepolia:demo reserve", "near:reporter.steadfi.testnet"]);
  });
  it("a runner that doesn't answer is down; paused or stuck past 20 min is a warning", () => {
    const r = quiet();
    r.runners.push({ chain: "arbitrum-sepolia", status: null });
    r.runners[0].status = { paused: true, slots: [{ run: { step: "reading", stepAt: NOW - STUCK_MS - 1, startedAt: NOW - STUCK_MS - 60_000 } }, { run: { step: "auction", stepAt: NOW - 60_000, startedAt: NOW - 120_000 } }] };
    const a = alertsFrom(r, NOW);
    expect(a.map((x) => [x.key, x.level])).toEqual([["runner:base-sepolia:paused", "warn"], ["runner:base-sepolia:stuck:0", "warn"], ["runner:arbitrum-sepolia", "down"]]);
  });
  it("OutLayer is flagged after 3 failed reads in a row, not after 2", () => {
    const r = quiet();
    r.outlayer[0].recent = [false, false, true];
    expect(alertsFrom(r, NOW)).toEqual([]);
    r.outlayer[0].recent = [false, false, false, true];
    expect(alertsFrom(r, NOW)[0].key).toBe("outlayer:reporter.steadfi.testnet");
  });
});

describe("what to send", () => {
  it("sends a new alert once and reports it cleared once", () => {
    const a = [{ key: "x", level: "warn" as const, text: "x" }];
    expect(diffAlerts([], a).raised).toHaveLength(1);
    expect(diffAlerts(["x"], a)).toEqual({ raised: [], cleared: [] });
    expect(diffAlerts(["x"], [])).toEqual({ raised: [], cleared: ["x"] });
  });
  it("the site's line names slow proofs first", () => {
    expect(summaryLine([]).level).toBe("ok");
    expect(summaryLine([{ key: "eth:a", level: "warn", text: "" }, { key: "outlayer:r", level: "warn", text: "" }]).text).toBe("Proofs are slow right now");
    expect(summaryLine([{ key: "runner:x", level: "down", text: "" }]).level).toBe("down");
  });
});
