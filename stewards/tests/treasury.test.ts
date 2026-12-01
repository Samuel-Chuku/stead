// A steward's treasury and how it covers a need: each test fails when its rule breaks.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { MAINNET_ASSETS, TESTNET_ASSETS, readInventory, assetByKey, type Inventory, type AssetKey } from "../src/treasury.js";
import { candidates, plan, capacity, sourceKey, type Need, type TimeModel } from "../src/routeplan.js";
import { Timings, withDeadline, aiReserveMs } from "../src/timings.js";
import type { Quote } from "../src/quoter.js";

const E18 = 10n ** 18n;
const eth = (x: number) => BigInt(Math.round(x * 1e6)) * 10n ** 12n;
const inv = (units: Partial<Record<AssetKey, bigint>>, unread: Inventory["unread"] = []): Inventory => ({ at: 0, units, unread });
const T: TimeModel = { sign: () => 35_000, deliver: (_f, _t, s) => s * 1000, aiReserve: 0, marginMs: 45_000, finalStep: 35_000 };
const q = (from: AssetKey, to: AssetKey, out: bigint, costBps = 15, seconds = 34): Quote => ({ from, to, amountIn: out + (out * BigInt(Math.round(costBps))) / 10_000n, amountOut: out, amountInUsd: 10, amountOutUsd: 10 * (1 - costBps / 10_000), costBps, seconds });
const A = MAINNET_ASSETS;

describe("the token set", () => {
  it("every asset's NEAR Intents id is in 1Click's token list, with the same decimals", () => {
    const list = JSON.parse(readFileSync(new URL("./fixtures/1click-tokens.json", import.meta.url), "utf8")).tokens as { assetId: string; decimals: number }[];
    for (const x of [...MAINNET_ASSETS, ...TESTNET_ASSETS]) {
      const t = list.find((y) => y.assetId === x.oneClick);
      expect(t, x.key).toBeTruthy();
      if (!x.testnet) expect(t!.decimals, x.key).toBe(x.decimals);
    }
  });
  it("covers ETH, WETH and USDC on Ethereum, Base and Arbitrum, and USDC, USDT, wNEAR on NEAR", () => {
    for (const c of ["ethereum", "base", "arbitrum"]) for (const s of ["ETH", "WETH", "USDC"]) expect(assetByKey(`${c}:${s}`, "mainnet"), `${c}:${s}`).toBeTruthy();
    for (const s of ["USDC", "USDT", "wNEAR"]) expect(assetByKey(`near:${s}`, "mainnet")).toBeTruthy();
  });
});

describe("inventory", () => {
  it("reads every listed asset; a chain that fails to read is marked unread, not counted as zero", async () => {
    const reads = {
      native: async (c: string) => { if (c === "ethereum") throw new Error("rpc down"); return eth(0.01); },
      erc20: async () => 5n,
      nep141: async () => 7n,
    };
    const r = await readInventory(reads, { home: "0x0000000000000000000000000000000000000001", near: "deep.near" }, "mainnet");
    expect(r.unread).toEqual(["ethereum"]);
    expect(r.units["ethereum:ETH"]).toBeUndefined();
    expect(r.units["base:ETH"]).toBe(eth(0.01));
    expect(r.units["near:USDC"]).toBe(7n);
  });
});

describe("covering a need", () => {
  const need: Need = { accept: ["arbitrum:ETH", "arbitrum:WETH"], units: eth(0.006), timeLeftMs: 300_000 };
  it("what it already holds on the target chain beats any move", () => {
    const i = inv({ "arbitrum:WETH": eth(0.007), "base:ETH": eth(0.05) });
    const p = plan(need, i, new Map(), candidates(need, i, A), T, A);
    expect(p[0].kind).toBe("have");
    expect(p[0].costBps).toBe(0);
  });
  it("a wrap/unwrap on the target chain beats a move", () => {
    const n: Need = { accept: ["arbitrum:ETH"], units: eth(0.006), timeLeftMs: 300_000 };
    const i = inv({ "arbitrum:WETH": eth(0.01), "base:ETH": eth(0.05) });
    const p = plan(n, i, new Map([["base:ETH", q("base:ETH", "arbitrum:ETH", eth(0.006))]]), candidates(n, i, A), T, A);
    expect(p[0].kind).toBe("convert");
  });
  it("WETH off the target chain is also tried as ETH after an unwrap (no 1Click route for Base WETH)", () => {
    const i = inv({ "base:WETH": eth(0.0135), "base:ETH": eth(0.0005) });
    const c = candidates(need, i, A).map(sourceKey);
    expect(c).toContain("base:WETH");
    expect(c).toContain("base:ETH+unwrap");
    const p = plan(need, i, new Map([["base:ETH+unwrap", q("base:ETH", "arbitrum:ETH", eth(0.006))]]), candidates(need, i, A), T, A);
    expect(p[0].feasible).toBe(true);
    expect(p[0].steps.find((s) => s.do === "move")).toMatchObject({ from: "base:ETH", via: "unwrap" });
  });
  it("a move brings only what is missing on the target chain, not the whole share", () => {
    const i = inv({ "arbitrum:ETH": eth(0.0021), "base:ETH": eth(0.05) }); // 0.002 spendable after Arbitrum's reserve
    const qs = new Map([["base:ETH", q("base:ETH", "arbitrum:ETH", eth(0.006))]]);
    const m = plan(need, i, qs, candidates(need, i, A), T, A)[0].steps.find((s) => s.do === "move");
    expect(m).toMatchObject({ amountOut: eth(0.004) });
  });
  it("the cheaper route wins when both arrive in time", () => {
    const i = inv({ "base:ETH": eth(0.05), "near:USDC": 100_000_000n });
    const qs = new Map([["base:ETH", q("base:ETH", "arbitrum:ETH", eth(0.006), 15)], ["near:USDC", q("near:USDC", "arbitrum:ETH", eth(0.006), 60)]]);
    expect(plan(need, i, qs, candidates(need, i, A), T, A)[0].why).toMatch(/^base:ETH/);
  });
  it("a route slower than the time left is never chosen", () => {
    const i = inv({ "base:ETH": eth(0.05) });
    const slow = new Map([["base:ETH", q("base:ETH", "arbitrum:ETH", eth(0.006), 15, 400)]]);
    const p = plan(need, i, slow, candidates(need, i, A), T, A);
    expect(p.every((x) => !x.feasible)).toBe(true);
  });
  it("the AI reserve comes out of the time left: a route that fits without it can miss with it", () => {
    const i = inv({ "base:ETH": eth(0.05) });
    const qs = new Map([["base:ETH", q("base:ETH", "arbitrum:ETH", eth(0.006), 15, 130)]]);
    const n: Need = { ...need, timeLeftMs: 250_000 }; // 35 + 130 + 35 = 200 s ≤ 205 s
    expect(plan(n, i, qs, candidates(n, i, A), T, A)[0].feasible).toBe(true);
    expect(plan(n, i, qs, candidates(n, i, A), { ...T, aiReserve: 8_000 }, A)[0].feasible).toBe(false);
  });
  it("two holdings combine only when no single one covers it", () => {
    const i = inv({ "base:ETH": eth(0.004), "ethereum:ETH": eth(0.0045) }); // Ethereum keeps 0.002 for gas
    const qs = new Map([["base:ETH", q("base:ETH", "arbitrum:ETH", eth(0.006))], ["ethereum:ETH", q("ethereum:ETH", "arbitrum:ETH", eth(0.006), 30)]]);
    const p = plan(need, i, qs, candidates(need, i, A), T, A);
    expect(p[0].kind).toBe("move2");
    expect(p[0].feasible).toBe(true);
    const enough = inv({ "base:ETH": eth(0.05), "ethereum:ETH": eth(0.05) });
    expect(plan(need, enough, qs, candidates(need, enough, A), T, A)[0].kind).toBe("move");
  });
  it("unread balances on the target chain: nothing is planned", () => {
    const i = inv({ "base:ETH": eth(0.05) }, ["arbitrum"]);
    expect(plan(need, i, new Map(), candidates(need, i, A), T, A)[0].feasible).toBe(false);
  });
});

describe("the gas reserve on each chain", () => {
  const need: Need = { accept: ["arbitrum:ETH", "arbitrum:WETH"], units: eth(0.006), timeLeftMs: 300_000 };
  it("a home's native coin keeps the chain's gas reserve: it is never counted as spendable", () => {
    const i = inv({ "arbitrum:ETH": eth(0.006) }); // all of it, but Arbitrum keeps 0.0001
    expect(plan(need, i, new Map(), candidates(need, i, A), T, A)[0].kind).not.toBe("have");
    expect(capacity(need, i, new Map(), candidates(need, i, A), T, A)).toBe(eth(0.0059));
  });
  it("a source holding only its gas reserve is not a source", () => {
    const i = inv({ "base:ETH": eth(0.00005) });
    expect(candidates(need, i, A).map(sourceKey)).not.toContain("base:ETH");
  });
  it("tokens have no reserve: all of a WETH or USDC holding counts", () => {
    const i = inv({ "arbitrum:WETH": eth(0.006) });
    expect(plan(need, i, new Map(), candidates(need, i, A), T, A)[0].kind).toBe("have");
  });
});

describe("bid capacity", () => {
  const need: Need = { accept: ["arbitrum:ETH", "arbitrum:WETH"], units: eth(0.012), timeLeftMs: 300_000 };
  it("is what it holds there plus what its routes deliver in time, never above the cap", () => {
    const i = inv({ "arbitrum:WETH": eth(0.001), "base:ETH": eth(0.004) });
    const qs = new Map([["base:ETH", q("base:ETH", "arbitrum:ETH", eth(0.012))]]);
    const c = capacity(need, i, qs, candidates(need, i, A), T, A);
    expect(c).toBeGreaterThan(eth(0.0049));
    expect(c).toBeLessThan(eth(0.005));
    expect(capacity(need, i, qs, candidates(need, i, A), T, A, eth(0.003))).toBe(eth(0.003));
  });
  it("a route that can't arrive in time adds nothing", () => {
    const i = inv({ "base:ETH": eth(0.05) });
    const slow = new Map([["base:ETH", q("base:ETH", "arbitrum:ETH", eth(0.012), 15, 400)]]);
    expect(capacity(need, i, slow, candidates(need, i, A), T, A)).toBe(0n);
  });
  it("a chain's ETH and WETH count as one pot, by their best route (not the small plain-ETH one)", () => {
    const i = inv({ "base:WETH": eth(0.0066), "base:ETH": eth(0.0002) });
    const qs = new Map([["base:ETH", q("base:ETH", "arbitrum:ETH", eth(0.012))], ["base:ETH+unwrap", q("base:ETH", "arbitrum:ETH", eth(0.012))]]);
    const c = capacity(need, i, qs, candidates(need, i, A), T, A);
    expect(c).toBeGreaterThan(eth(0.0067));
    expect(c).toBeLessThan(eth(0.0068));
  });
  it("one holding counts once, whichever of its routes is quoted", () => {
    const i = inv({ "base:WETH": eth(0.01), "base:ETH": eth(0.001) });
    const qs = new Map([["base:ETH", q("base:ETH", "arbitrum:ETH", eth(0.012))], ["base:ETH+unwrap", q("base:ETH", "arbitrum:ETH", eth(0.012))]]);
    expect(capacity(need, i, qs, candidates(need, i, A), T, A)).toBeLessThan(eth(0.0111));
  });
});

describe("timings and the AI deadline", () => {
  it("plans with the measured 90th percentile, and the default before any sample", () => {
    const t = new Timings();
    expect(t.p90("sign:arbitrum")).toBe(40_000);
    for (const ms of [30_000, 31_000, 32_000, 33_000, 34_000, 35_000, 36_000, 37_000, 38_000, 90_000]) t.record("sign:arbitrum", ms);
    expect(t.p90("sign:arbitrum")).toBe(38_000);
  });
  it("the AI reserve is its measured time, capped; zero when the model is off", () => {
    const t = new Timings();
    for (let k = 0; k < 10; k++) t.record("ai", 3_000);
    expect(aiReserveMs(t, true, 8_000)).toBe(3_000);
    for (let k = 0; k < 10; k++) t.record("ai", 30_000);
    expect(aiReserveMs(t, true, 8_000)).toBe(8_000);
    expect(aiReserveMs(t, false, 8_000)).toBe(0);
  });
  it("a model that doesn't answer in time is cut off: the steward goes on with the planner's choice", async () => {
    const never = new Promise<string>(() => {});
    const r = await withDeadline(never, 50);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.why).toBe("timeout");
    const down = await withDeadline(Promise.reject(new Error("503")), 1000);
    expect(down.ok).toBe(false);
    const fast = await withDeadline(Promise.resolve("route 2"), 1000);
    expect(fast).toMatchObject({ ok: true, value: "route 2" });
  });
});

void E18;
