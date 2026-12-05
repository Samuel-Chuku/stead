// Testnet NEAR Intents through Tidepool, and the rebalancer that uses it: each test fails when its rule breaks.
import { describe, it, expect } from "vitest";
import { executeMove, guard, type Limits, type MoveDeps, type MoveRecord, type MoveRequest, type Who } from "../src/mover.js";
import { quote as askQuote, type Quote, type QuoteRequest } from "../src/quoter.js";
import { venueFor, ONECLICK_VENUE, TIDEPOOL_VENUE } from "../src/venue.js";
import { assetByKey, type Inventory } from "../src/treasury.js";
import { Rebalancer, rebalancePlan, unwrapPlan, DEFAULT_REBALANCE, type RebalanceCfg } from "../src/rebalance.js";

const who: Who = { name: "pool", home: "0x3d9402Df2967611999bE54FCeD801b61EC4B8dCD", near: "pool.steadfi.testnet" };
const limits: Limits = { maxUsdPerMove: 12, maxUsdPerDay: 50, maxCostBps: 300 };
const E15 = 10n ** 15n;
const DEP = "0x7C401301d951BF8204D4b57fC4A3CeABf64eA003";
const req: MoveRequest = { key: "rebalance:base-sepolia:ETH>arbitrum-sepolia:ETH:1", from: "base-sepolia:ETH", to: "arbitrum-sepolia:ETH", amountOut: 5n * E15, budgetMs: 60_000 };
const q = (over: Partial<Quote> = {}): Quote => ({ from: "base-sepolia:ETH", to: "arbitrum-sepolia:ETH", amountIn: 5_063n * 10n ** 12n, amountOut: 5n * E15, amountInUsd: 7.73, amountOutUsd: 7.63, costBps: 131, seconds: 60, depositAddress: DEP, ...over });

function fakes(o: { quote?: Quote; statuses?: string[]; venue?: "tidepool" | "1click" | null; spent?: number; records?: MoveRecord[] } = {}) {
  const log = new Map<string, MoveRecord>((o.records ?? []).map((r) => [r.key, r]));
  const sent: string[] = [];
  const quotes: QuoteRequest[] = [];
  let now = 0;
  let spent = o.spent ?? 0;
  const statuses = [...(o.statuses ?? ["PROCESSING", "SUCCESS"])];
  const deps: MoveDeps = {
    liveQuote: async (r) => (quotes.push(r), { ok: true, quote: o.quote ?? q() }),
    unwrap: async () => "0xunwrap",
    sendNative: async (chain, to, units) => (sent.push(`native ${chain} ${to} ${units}`), "0xdeposit"),
    sendErc20: async () => "0xerc20",
    sendNep141: async () => "near",
    submit: async () => undefined,
    status: async () => ({ status: statuses.length > 1 ? statuses.shift()! : statuses[0], txs: ["0xdelivered"] }),
    held: async () => 25n * E15,
    log: { get: (k) => log.get(k), put: (r) => void log.set(r.key, r), all: () => [...log.values()] },
    spentTodayUsd: () => spent,
    addSpentUsd: (u) => void (spent += u),
    sleep: async (ms) => void (now += ms),
    now: () => now,
    network: "testnet",
    venue: o.venue === undefined ? "tidepool" : o.venue,
  };
  return { deps, log, sent, quotes };
}

describe("the venue", () => {
  it("mainnet always goes to 1Click, whatever the setting says", () => {
    expect(venueFor("mainnet", "tidepool")).toBe(ONECLICK_VENUE);
    expect(venueFor("mainnet", undefined)?.api).toMatch(/1click\.chaindefuser\.com/);
  });
  it("testnet goes to Tidepool only when chosen; otherwise nowhere", () => {
    expect(venueFor("testnet", "tidepool")).toBe(TIDEPOOL_VENUE);
    expect(venueFor("testnet", undefined)).toBeNull();
    expect(venueFor("testnet", "1click")).toBeNull();
  });
  it("a quote through Tidepool asks Tidepool, with Tidepool's ids; a pair it has no route for is refused without a call", async () => {
    const calls: { url: string; body: any }[] = [];
    const fetchFn = (async (url: string, init: { body: string }) => {
      calls.push({ url, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ quote: { amountIn: "5063000000000000", amountOut: "5000000000000000", amountInUsd: "7.7", amountOutUsd: "7.6", depositAddress: DEP, timeEstimate: 60 } }));
    }) as unknown as typeof fetch;
    const from = assetByKey("base-sepolia:ETH", "testnet")!, to = assetByKey("arbitrum-sepolia:ETH", "testnet")!;
    const r = await askQuote({ from, to, amountOut: 5n * E15, recipient: who.home, refundTo: who.home, live: true, venue: TIDEPOOL_VENUE }, fetchFn);
    expect(r.ok).toBe(true);
    expect(calls[0].url).toBe(`${TIDEPOOL_VENUE.api}/quote`);
    expect([calls[0].body.originAsset, calls[0].body.destinationAsset]).toEqual(["nep141:base.tp-omft.testnet", "nep141:arb.tp-omft.testnet"]);
    const weth = assetByKey("base-sepolia:WETH", "testnet")!;
    const none = await askQuote({ from: weth, to, amountOut: 5n * E15, recipient: who.home, refundTo: who.home, live: true, venue: TIDEPOOL_VENUE }, fetchFn);
    expect(none.ok).toBe(false);
    expect(calls).toHaveLength(1);
  });
});

describe("the guard on testnet", () => {
  it("refuses every testnet move without the Tidepool venue", () => {
    expect(guard(req, q(), who, limits, 0, "testnet", 10n ** 18n, null)).toMatch(/Tidepool/);
    expect(guard(req, q(), who, limits, 0, "testnet", 10n ** 18n, "1click")).toMatch(/Tidepool/);
    expect(guard(req, q(), who, limits, 0, "testnet", 10n ** 18n, "tidepool")).toBeNull();
  });
  it("refuses Tidepool on mainnet", () => {
    expect(guard({ ...req, from: "base:ETH", to: "arbitrum:ETH" }, q({ from: "base:ETH", to: "arbitrum:ETH" }), who, { ...limits, maxUsdPerMove: 25 }, 0, "mainnet", 10n ** 18n, "tidepool")).toMatch(/1Click/);
  });
  it("refuses a move above Tidepool's 0.006 ETH cap, over the daily limit, or of a token", () => {
    expect(guard(req, q({ amountIn: 6n * E15 + 1n }), who, limits, 0, "testnet", 10n ** 18n, "tidepool")).toMatch(/0\.006/);
    expect(guard(req, q(), who, limits, 45, "testnet", 10n ** 18n, "tidepool")).toMatch(/daily/);
    expect(guard({ ...req, from: "base-sepolia:WETH" }, q({ from: "base-sepolia:WETH" }), who, limits, 0, "testnet", 10n ** 18n, "tidepool")).toMatch(/native ETH only/);
  });
});

describe("a testnet move", () => {
  it("is delivered only to its own home and refunded only to its own home", async () => {
    const f = fakes();
    const r = await executeMove(req, who, f.deps, limits);
    expect(r.state).toBe("delivered");
    expect([f.quotes[0].recipient, f.quotes[0].refundTo]).toEqual([who.home, who.home]);
  });
  it("same key twice: one deposit", async () => {
    const f = fakes({ statuses: ["PROCESSING"] });
    const a = await executeMove({ ...req, budgetMs: 6_000 }, who, f.deps, limits);
    expect(a.state).toBe("timeout");
    await executeMove({ ...req, budgetMs: 6_000 }, who, f.deps, limits);
    expect(f.sent).toHaveLength(1);
  });
  it("without the venue, nothing is quoted or sent", async () => {
    const f = fakes({ venue: null });
    const r = await executeMove(req, who, f.deps, limits);
    expect([r.state, f.quotes.length, f.sent.length]).toEqual(["refused", 0, 0]);
  });
});

const cfg: RebalanceCfg = { chains: ["base-sepolia", "arbitrum-sepolia"], ...DEFAULT_REBALANCE, network: "testnet" };
const inv = (base: bigint, arb: bigint, unread: Inventory["unread"] = []): Inventory => ({ at: 0, units: { "base-sepolia:ETH": base, "arbitrum-sepolia:ETH": arb }, unread });
const RES = 50_000_000_000_000n; // Base Sepolia's gas reserve (Arbitrum's is 0.0001)

describe("the rebalance plan", () => {
  it("moves to the chain under its floor, from the richest, at most 0.0058 ETH delivered", () => {
    const p = rebalancePlan(inv(40n * E15 + RES, 4n * E15), cfg)!;
    expect([p.from, p.to, p.amountOut]).toEqual(["base-sepolia:ETH", "arbitrum-sepolia:ETH", 5_800n * 10n ** 12n]);
  });
  it("its largest move stays under Tidepool's 0.006 cap on what is sent, with 1.5 % of cost on top", () => {
    expect((DEFAULT_REBALANCE.maxMove * 10_150n) / 10_000n).toBeLessThanOrEqual(6n * E15);
  });
  it("never takes the source under its own floor", () => {
    const p = rebalancePlan(inv(23n * E15 + RES, 0n), cfg)!;
    expect(p.amountOut).toBeLessThanOrEqual(3n * E15);
    expect(rebalancePlan(inv(20n * E15 + RES, 0n), cfg)).toBeNull();
  });
  it("does nothing when every chain is at its floor, when the move would be tiny, or when a chain is unread", () => {
    expect(rebalancePlan(inv(30n * E15, 25n * E15), cfg)).toBeNull();
    expect(rebalancePlan(inv(40n * E15, 19_900n * 10n ** 12n + 100_000_000_000_000n), cfg)).toBeNull();
    expect(rebalancePlan(inv(40n * E15, 0n, ["arbitrum-sepolia"]), cfg)).toBeNull();
  });
});

describe("the rebalancer", () => {
  // Arbitrum 0.015 ETH spendable (plus its 0.0001 gas reserve): 0.005 short of the 0.02 floor, what the fake quote delivers
  const make = (f: ReturnType<typeof fakes>, coolMs = 600_000) => new Rebalancer(who, { readInventory: async () => inv(40n * E15, 15n * E15 + 100_000_000_000_000n), move: f.deps, log: () => undefined }, cfg, limits, 600_000, coolMs, 6_000);
  it("never runs while a rescue is going", async () => {
    const f = fakes();
    const r = make(f);
    expect((await r.maybe(0, true)).did).toBe("skip");
    expect(f.quotes).toHaveLength(0);
    expect((await r.maybe(0, false)).did).toBe("move");
  });
  it("runs at most once every 10 minutes", async () => {
    const f = fakes();
    const r = make(f);
    await r.maybe(0, false);
    expect((await r.maybe(60_000, false)).did).toBe("skip");
    expect(f.quotes).toHaveLength(1);
  });
  it("waits on an undelivered move before any new one, never re-sending it", async () => {
    const f = fakes({ statuses: ["PROCESSING"] });
    const r = make(f);
    const a = await r.maybe(0, false);
    expect(a.did === "move" && a.record.state).toBe("timeout");
    const b = await r.maybe(600_000, false);
    expect(b.did).toBe("wait");
    expect(f.sent).toHaveLength(1);
  });
  it("stops for a person when a move was quoted but its deposit wasn't recorded", async () => {
    const f = fakes({ records: [{ key: "rebalance:x", at: "", state: "refused", from: "base-sepolia:ETH", to: "arbitrum-sepolia:ETH", amountOut: "1", note: "stopped after quoting: check deposit address 0xabc" }] });
    const o = await make(f).maybe(0, false);
    expect(o.did === "skip" && o.why).toMatch(/needs a person/);
    expect(f.quotes).toHaveLength(0);
  });
  it("after three failures in a row, asks for no quote for 10 minutes", async () => {
    const f = fakes({ quote: q({ costBps: 900 }) });
    const r = make(f, 1_200_000); // paused until 1.2 M ms + 1.2 M ms = 2.4 M ms
    for (let i = 0; i < 3; i++) await r.maybe(i * 600_000, false);
    expect(f.quotes).toHaveLength(3);
    const o = await r.maybe(3 * 600_000, false);
    expect(o.did === "skip" && o.why).toMatch(/paused/);
    expect(f.quotes).toHaveLength(3);
    await r.maybe(2_400_000, false);
    expect(f.quotes).toHaveLength(4);
  });
});

describe("bought-back WETH", () => {
  const withWeth = (base: bigint, arb: bigint, arbWeth: bigint): Inventory => ({ at: 0, units: { "base-sepolia:ETH": base, "arbitrum-sepolia:ETH": arb, "arbitrum-sepolia:WETH": arbWeth }, unread: [] });
  it("a chain under its floor unwraps its own WETH first, only as much as it needs", () => {
    expect(unwrapPlan(withWeth(40n * E15, 10n * E15, 16n * E15), cfg)).toEqual({ chain: "arbitrum-sepolia", units: 10n * E15 + 100_000_000_000_000n });
    expect(unwrapPlan(withWeth(40n * E15, 10n * E15, 3n * E15), cfg)).toEqual({ chain: "arbitrum-sepolia", units: 3n * E15 });
    expect(unwrapPlan(withWeth(40n * E15, 30n * E15, 16n * E15), cfg)).toBeNull();
  });
  it("a chain with no gas doesn't try to unwrap: a move brings ETH there first", () => {
    expect(unwrapPlan(withWeth(40n * E15, 0n, 16n * E15), cfg)).toBeNull();
    expect(rebalancePlan(withWeth(40n * E15, 0n, 16n * E15), cfg)?.to).toBe("arbitrum-sepolia:ETH");
  });
  it("the rebalancer unwraps before it moves anything across chains, and never while busy", async () => {
    const f = fakes();
    const unwraps: string[] = [];
    f.deps.unwrap = async (chain, units) => (unwraps.push(`${chain} ${units}`), "0xunwrap");
    const r = new Rebalancer(who, { readInventory: async () => withWeth(40n * E15, 10n * E15, 16n * E15), move: f.deps, log: () => undefined }, cfg, limits, 600_000, 600_000, 6_000);
    expect((await r.maybe(0, true)).did).toBe("skip");
    expect((await r.maybe(0, false)).did).toBe("unwrap");
    expect(unwraps).toEqual([`arbitrum-sepolia ${10n * E15 + 100_000_000_000_000n}`]);
    expect(f.quotes).toHaveLength(0);
  });
});

describe("bidding with moves on testnet (STEWARD_TREASURY=live)", () => {
  it("testnet only through Tidepool; mainnet only with real funds, whatever the venue setting", async () => {
    const { treasuryLiveFor } = await import("../src/venue.js");
    expect(treasuryLiveFor("live", "testnet", false, "tidepool")).toBe(true);
    expect(treasuryLiveFor("live", "testnet", false, undefined)).toBe(false);
    expect(treasuryLiveFor("rebalance", "testnet", false, "tidepool")).toBe(false);
    expect(treasuryLiveFor("live", "mainnet", true, undefined)).toBe(true);
    expect(treasuryLiveFor("live", "mainnet", false, "tidepool")).toBe(false);
  });
  it("a survey through Tidepool asks Tidepool, for at most what one move may bring, with its ids", async () => {
    const { survey } = await import("../src/treasuryio.js");
    const { TIDEPOOL_MAX_OUT } = await import("../src/venue.js");
    const { Timings } = await import("../src/timings.js");
    const { tmpdir } = await import("node:os");
    const asked: any[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (url: string, init: { body: string }) => {
      asked.push({ url, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ quote: { amountIn: "5900000000000000", amountOut: String(TIDEPOOL_MAX_OUT), amountInUsd: "9", amountOutUsd: "8.9", depositAddress: DEP, timeEstimate: 60 } }));
    }) as unknown as typeof fetch;
    try {
      const reads = { native: async (c: string) => (c === "base-sepolia" ? 40n * E15 : 1n * E15), erc20: async () => 0n, nep141: async () => 0n };
      await survey(who, { accept: ["arbitrum-sepolia:ETH", "arbitrum-sepolia:WETH"], units: 16n * E15, timeLeftMs: 120_000 }, "testnet", new Timings(`${tmpdir()}/tp-${Date.now()}.json`), false, undefined, reads as any, TIDEPOOL_VENUE);
    } finally {
      globalThis.fetch = real;
    }
    const tp = asked.filter((a) => a.url.startsWith(TIDEPOOL_VENUE.api));
    expect(tp.length).toBeGreaterThan(0);
    expect(asked.every((a) => a.url.startsWith(TIDEPOOL_VENUE.api))).toBe(true);
    expect(tp.every((a) => BigInt(a.body.amount) <= TIDEPOOL_MAX_OUT)).toBe(true);
    expect(tp.map((a) => a.body.destinationAsset)).toContain("nep141:arb.tp-omft.testnet");
  });
  it("Tidepool's 60 s estimate gives way to the steward's own p90 after three real deliveries, not before", async () => {
    const { timeModel } = await import("../src/treasuryio.js");
    const { Timings } = await import("../src/timings.js");
    const { tmpdir } = await import("node:os");
    const t = new Timings(`${tmpdir()}/tp-${Date.now()}-b.json`);
    const k = "deliver:base-sepolia:ETH>arbitrum-sepolia:ETH";
    t.record(k, 30_000);
    t.record(k, 33_000);
    expect(timeModel(t, false, "arbitrum-sepolia", true).deliver("base-sepolia:ETH", "arbitrum-sepolia:ETH", 60)).toBe(60_000);
    t.record(k, 35_000);
    expect(timeModel(t, false, "arbitrum-sepolia", true).deliver("base-sepolia:ETH", "arbitrum-sepolia:ETH", 60)).toBeLessThan(40_000);
    expect(timeModel(t, false, "arbitrum-sepolia", false).deliver("base-sepolia:ETH", "arbitrum-sepolia:ETH", 60)).toBe(60_000);
  });
});

describe("a top-up after a failed bring", () => {
  const share = 6_000_000_000_000_000n;
  it("goes ahead only when what is held covers the share, in the token or in ETH above the gas reserve", async () => {
    const { heldCoversTopup, GAS_RESERVE } = await import("../src/treasury.js");
    for (const chain of ["arbitrum", "arbitrum-sepolia"] as const) {
      expect(heldCoversTopup({ eth: 0n, token: share }, share, chain)).toBe(true);
      expect(heldCoversTopup({ eth: share + GAS_RESERVE[chain], token: 0n }, share, chain)).toBe(true);
      // short by one wei, or ETH that would eat the gas reserve: nothing is sent
      expect(heldCoversTopup({ eth: 0n, token: share - 1n }, share, chain)).toBe(false);
      expect(heldCoversTopup({ eth: share + GAS_RESERVE[chain] - 1n, token: 0n }, share, chain)).toBe(false);
    }
  });
});
