// Moving a steward's money through NEAR Intents: each test fails when its rule breaks.
import { describe, it, expect } from "vitest";
import { executeMove, guard, type MoveDeps, type MoveRecord, type MoveRequest, type Who, type Limits } from "../src/mover.js";
import type { Quote, QuoteRequest } from "../src/quoter.js";

const who: Who = { name: "deep", home: "0x8331899246F5AfEB1b80AF0C3Ee0b06D15C036f4", near: "deep.usestead.near" };
const limits: Limits = { maxUsdPerMove: 25, maxUsdPerDay: 100, maxCostBps: 300 };
const E15 = 10n ** 15n;
const DEP = "0x1111111111111111111111111111111111111111";
const req: MoveRequest = { key: "rescue-7:topup", from: "base:ETH", to: "arbitrum:ETH", amountOut: 6n * E15, budgetMs: 60_000 };
const quote = (over: Partial<Quote> = {}): Quote => ({ from: "base:ETH", to: "arbitrum:ETH", amountIn: 6_070n * 10n ** 12n, amountOut: 6n * E15, amountInUsd: 10.3, amountOutUsd: 10.17, costBps: 115, seconds: 34, depositAddress: DEP, ...over });

function fakes(o: { quote?: Quote; statuses?: string[]; held?: bigint; network?: "mainnet" | "testnet"; spent?: number } = {}) {
  const log = new Map<string, MoveRecord>();
  const sent: string[] = [];
  const quotes: QuoteRequest[] = [];
  let now = 0;
  let spent = o.spent ?? 0;
  const statuses = [...(o.statuses ?? ["PENDING_DEPOSIT", "PROCESSING", "SUCCESS"])];
  const deps: MoveDeps = {
    liveQuote: async (q) => (quotes.push(q), { ok: true, quote: o.quote ?? quote() }),
    unwrap: async (chain, units) => (sent.push(`unwrap ${chain} ${units}`), "0xunwrap"),
    sendNative: async (chain, to, units) => (sent.push(`native ${chain} ${to} ${units}`), "0xdeposit"),
    sendErc20: async (chain, token, to, units) => (sent.push(`erc20 ${chain} ${token} ${to} ${units}`), "0xdeposit"),
    sendNep141: async (c, to, units) => (sent.push(`nep141 ${c} ${to} ${units}`), "neardeposit"),
    submit: async () => undefined,
    status: async () => ({ status: statuses.length > 1 ? statuses.shift()! : statuses[0], txs: ["0xdelivered"] }),
    held: async () => o.held ?? 10n ** 17n,
    log: { get: (k) => log.get(k), put: (r) => void log.set(r.key, r) },
    spentTodayUsd: () => spent,
    addSpentUsd: (u) => void (spent += u),
    sleep: async (ms) => void (now += ms),
    now: () => now,
    network: o.network ?? "mainnet",
  };
  return { deps, log, sent, quotes, spent: () => spent };
}

describe("the guard", () => {
  it("refuses on testnet: NEAR Intents has no testnet", () => {
    expect(guard(req, quote(), who, limits, 0, "testnet", 10n ** 18n)).toMatch(/testnet/);
  });
  it("refuses a move over the per-move limit, over the daily limit, or too costly", () => {
    expect(guard(req, quote({ amountInUsd: 30 }), who, limits, 0, "mainnet", 10n ** 18n)).toMatch(/per-move/);
    expect(guard(req, quote(), who, limits, 95, "mainnet", 10n ** 18n)).toMatch(/daily/);
    expect(guard(req, quote({ costBps: 450 }), who, limits, 0, "mainnet", 10n ** 18n)).toMatch(/bps/);
  });
  it("refuses a token outside the set, a quote for another pair or for less, and more than it holds", () => {
    expect(guard({ ...req, from: "base:USDT" as never }, quote(), who, limits, 0, "mainnet", 10n ** 18n)).toMatch(/token set/);
    expect(guard(req, quote({ to: "base:ETH" }), who, limits, 0, "mainnet", 10n ** 18n)).toMatch(/another pair/);
    expect(guard(req, quote({ amountOut: 5n * E15 }), who, limits, 0, "mainnet", 10n ** 18n)).toMatch(/less/);
    expect(guard(req, quote(), who, limits, 0, "mainnet", 1n)).toMatch(/holds/);
  });
  it("refuses a move that would spend the source chain's gas reserve", () => {
    const held = quote().amountIn + 10n ** 13n; // 0.00001 ETH left: below Base's 0.00005 reserve
    expect(guard(req, quote(), who, limits, 0, "mainnet", held)).toMatch(/gas reserve on base/);
    expect(guard(req, quote(), who, limits, 0, "mainnet", quote().amountIn + 10n ** 14n)).toBeNull();
  });
  it("refuses a deposit address of the wrong shape for the source chain", () => {
    expect(guard(req, quote({ depositAddress: "abc" }), who, limits, 0, "mainnet", 10n ** 18n)).toMatch(/deposit address/);
  });
});

describe("a move", () => {
  it("tells 1Click to deliver only to its own home and refund only to its own home", async () => {
    const f = fakes();
    await executeMove(req, who, f.deps, limits);
    expect(f.quotes[0].recipient).toBe(who.home);
    expect(f.quotes[0].refundTo).toBe(who.home);
  });
  it("a NEAR source refunds to its own NEAR account", async () => {
    const f = fakes({ quote: quote({ from: "near:USDC", depositAddress: "a".repeat(64), amountIn: 21_000_000n, amountInUsd: 21 }) });
    await executeMove({ ...req, from: "near:USDC" }, who, f.deps, limits);
    expect(f.quotes[0].refundTo).toBe(who.near);
    expect(f.sent[0]).toMatch(/^nep141 17208628/);
  });
  it("deposits the quoted amount once and waits for delivery", async () => {
    const f = fakes();
    const r = await executeMove(req, who, f.deps, limits);
    expect(r.state).toBe("delivered");
    expect(f.sent).toEqual([`native base ${DEP} ${quote().amountIn}`]);
    expect(f.spent()).toBeCloseTo(10.3);
  });
  it("the same key never deposits twice: a timeout is waited on again, not re-sent", async () => {
    const f = fakes({ statuses: ["PENDING_DEPOSIT"] });
    const first = await executeMove({ ...req, budgetMs: 9_000 }, who, f.deps, limits);
    expect(first.state).toBe("timeout");
    const again = await executeMove({ ...req, budgetMs: 9_000 }, who, f.deps, limits);
    expect(again.state).toBe("timeout");
    expect(f.sent.filter((s) => s.startsWith("native"))).toHaveLength(1);
  });
  it("stopped between quote and recorded deposit: refuses to guess, names the address to check", async () => {
    const f = fakes();
    f.deps.log.put({ key: req.key, at: "", state: "quoted", from: req.from, to: req.to, amountOut: "1", depositAddress: DEP });
    const r = await executeMove(req, who, f.deps, limits);
    expect(r.state).toBe("refused");
    expect(r.note).toMatch(DEP);
    expect(f.sent).toHaveLength(0);
  });
  it("a refused move sends nothing", async () => {
    const f = fakes({ quote: quote({ amountInUsd: 40 }) });
    const r = await executeMove(req, who, f.deps, limits);
    expect(r.state).toBe("refused");
    expect(f.sent).toHaveLength(0);
  });
  it("on testnet nothing moves", async () => {
    const f = fakes({ network: "testnet" });
    expect((await executeMove(req, who, f.deps, limits)).state).toBe("refused");
    expect(f.sent).toHaveLength(0);
    expect(f.quotes).toHaveLength(0);
  });
  it("unwraps WETH before sending its ETH, leaving the gas reserve in place", async () => {
    const f = fakes();
    let ethHeld = 7n * 10n ** 12n; // like deep after its test move: 0.000007 ETH on Base
    f.deps.held = async (k) => (k === "base:ETH" ? ethHeld : 7n * E15);
    f.deps.unwrap = async (chain, units) => (f.sent.push(`unwrap ${chain} ${units}`), (ethHeld += units), "0xunwrap");
    const r = await executeMove({ ...req, via: "unwrap" }, who, f.deps, limits);
    expect(f.sent[0]).toMatch(/^unwrap base /);
    expect(f.sent[1]).toMatch(/^native base /);
    expect(r.state).toBe("delivered");
    expect(ethHeld - quote().amountIn).toBeGreaterThanOrEqual(5n * 10n ** 13n); // reserve still there
  });
  it("a refund is recorded as such, with 1Click's word for it", async () => {
    const f = fakes({ statuses: ["REFUNDED"] });
    const r = await executeMove(req, who, f.deps, limits);
    expect(r.state).toBe("refunded");
    expect(r.note).toMatch(/REFUNDED/);
  });
});
