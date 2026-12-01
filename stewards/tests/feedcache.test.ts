import { describe, it, expect } from "vitest";
import { ContractCache, fetchContract, isLivePosition, POSITION_SWEEP_MS } from "../src/records.js";
import { ActivityWatch, PAGE, type TxItem } from "../src/activity.js";

const health = (coll: string, debt: string) => ({ hf_wad: "1", collateral_base: coll, debt_base: debt, collateral_price_base: "1", debt_price_base: "1", block: 1, at_ns: "1", source: "verified" });
const pos = (id: number, o: any = {}) => ({ id, owner: "b", market_id: 0, path: "p", evm_address: "0x1", payout: "0x2", next_nonce: 1, pending: null, health: health("100", "50"), active_auction: null, open_rescues: [], premium_cap_base: "0", premium_used_base: "0", ...o });
const rescue = (id: number, position_id: number, state: string, claims: string[]) => ({ id, position_id, state, members: claims.map((c) => ({ steward: "s", claim_id: c })), bids: [] });

/** A fake contract: its state can be changed between refreshes; every view call is counted. */
function chain() {
  const st = {
    positions: [pos(0, { health: health("0", "0") }), pos(1, { health: health("0", "0") }), pos(2), pos(3, { open_rescues: [2] })] as any[],
    rescues: [rescue(0, 0, "bought_back", ["0-0-0"]), rescue(1, 1, "settled", ["1-1-0"]), rescue(2, 3, "open", ["3-2-0"])] as any[],
  };
  const calls: string[] = [];
  const view = async <T,>(_c: string, m: string, a: any): Promise<T> => {
    calls.push(m === "get_position" ? `pos${a.position_id}` : m === "get_claim" ? `claim${a.token_id}` : m);
    if (m === "get_rescues") return st.rescues.filter((r) => r.id >= a.from).slice(0, a.limit) as T;
    if (m === "get_position") return (st.positions[a.position_id] ?? null) as T;
    if (m === "get_claim") return { token_id: a.token_id, status: "open" } as T;
    if (m === "get_market") return { chain_id: 8453, collateral: "0xc", debt: "0xd", collateral_decimals: 18, debt_decimals: 6 } as T;
    if (m === "get_roles") return ["o", [], ["s"], false] as T;
    throw new Error(m);
  };
  return { st, calls, view };
}
const sym = async () => "TOK";
const T = 1_000_000_000_000;

describe("the feed's contract cache", () => {
  it("gives the same records as a full re-read", async () => {
    const a = chain(), b = chain();
    expect(await new ContractCache("c").refresh(a.view, sym, new Set(), T)).toEqual(await fetchContract("c", b.view, sym));
  });
  it("after the first read, re-reads only live rescues, live positions and live claims", async () => {
    const { calls, view } = chain();
    const cache = new ContractCache("c");
    await cache.refresh(view, sym, new Set(), T);
    calls.length = 0;
    await cache.refresh(view, sym, new Set(), T + 60_000);
    // rescues from the live one (2); positions 2 (on Aave) and 3 (live rescue) + the next id; claim of rescue 2
    expect(calls).toEqual(["get_rescues", "pos2", "pos3", "pos4", "claim3-2-0"]);
  });
  it("re-reads a closed position on the 30-minute sweep, or at once when activity names it", async () => {
    const { calls, view } = chain();
    const cache = new ContractCache("c");
    await cache.refresh(view, sym, new Set(), T);
    calls.length = 0;
    await cache.refresh(view, sym, new Set([1]), T + 60_000);
    expect(calls).toContain("pos1");
    expect(calls).not.toContain("pos0");
    calls.length = 0;
    await cache.refresh(view, sym, new Set(), T + POSITION_SWEEP_MS);
    expect(calls).toContain("pos0");
    calls.length = 0;
    await cache.refresh(view, sym, "all", T + POSITION_SWEEP_MS + 1000);
    expect(calls.filter((c) => c.startsWith("pos"))).toEqual(["pos0", "pos1", "pos2", "pos3", "pos4"]);
  });
  it("reads a finished rescue's claims once more after it ends, then never again", async () => {
    const { st, calls, view } = chain();
    const cache = new ContractCache("c");
    await cache.refresh(view, sym, new Set(), T);
    st.rescues[2] = rescue(2, 3, "bought_back", ["3-2-0"]);
    st.positions[3] = pos(3, { health: health("0", "0") });
    calls.length = 0;
    await cache.refresh(view, sym, new Set(), T + 60_000);
    expect(calls).toContain("claim3-2-0");
    calls.length = 0;
    await cache.refresh(view, sym, new Set(), T + 120_000);
    expect(calls).toEqual(["get_rescues", "pos2", "pos4"]);
  });
  it("picks up a new position and a new rescue", async () => {
    const { st, view } = chain();
    const cache = new ContractCache("c");
    await cache.refresh(view, sym, new Set(), T);
    st.positions.push(pos(4));
    st.rescues.push(rescue(3, 4, "auction", []));
    const r = await cache.refresh(view, sym, new Set(), T + 60_000);
    expect(r.positions.map((p) => p.id)).toEqual([0, 1, 2, 3, 4]);
    expect(r.rescues.map((x) => x.id)).toEqual([0, 1, 2, 3]);
  });
  it("treats a position as live while anything is on Aave, waiting, auctioned, claimed or never read", () => {
    expect(isLivePosition(pos(0, { health: health("0", "0") }) as any)).toBe(false);
    expect(isLivePosition(pos(0) as any)).toBe(true);
    expect(isLivePosition(pos(0, { health: null }) as any)).toBe(true);
    expect(isLivePosition(pos(0, { health: health("0", "0"), pending: {} }) as any)).toBe(true);
    expect(isLivePosition(pos(0, { health: health("0", "0"), active_auction: 1 }) as any)).toBe(true);
    expect(isLivePosition(pos(0, { health: health("0", "0"), open_rescues: [1] }) as any)).toBe(true);
  });
});

const tx = (n: number, method = "sign_action", ok = true): TxItem => ({ tx: `t${n}`, signer: "u", tsNs: String(1000 + n), method, ok });
describe("activity check", () => {
  it("names the positions the newest transactions touched (by position or by rescue)", async () => {
    const w = new ActivityWatch("c");
    const args: Record<string, any> = { t3: { position_id: 7 }, t4: { rescue_id: 2 }, t5: { premium_bps: 1 } };
    expect(await w.touched(async () => [tx(2)], async () => null, () => undefined)).toEqual(new Set()); // first look
    const got = await w.touched(async () => [tx(5, "bid"), tx(4, "close_auction"), tx(3), tx(2)], async (t) => args[t], (id) => (id === 2 ? 9 : undefined));
    expect(got).toEqual(new Set([7, 9]));
    // nothing new: nothing touched, nothing read
    let asked = 0;
    expect(await w.touched(async () => [tx(5, "bid"), tx(4)], async () => (asked++, {}), () => undefined)).toEqual(new Set());
    expect(asked).toBe(0);
  });
  it("skips failed transactions and methods that name no position", async () => {
    const w = new ActivityWatch("c");
    await w.touched(async () => [tx(1)], async () => null, () => undefined);
    let asked = 0;
    expect(await w.touched(async () => [tx(3, "sign_action", false), tx(2, "register_steward"), tx(1)], async () => (asked++, { position_id: 1 }), () => undefined)).toEqual(new Set());
    expect(asked).toBe(0);
  });
  it("re-reads everything once when it can't tell: a full page of new transactions, an unreadable one, an unknown rescue", async () => {
    const page = Array.from({ length: PAGE }, (_, i) => tx(100 - i));
    const a = new ActivityWatch("c");
    await a.touched(async () => [tx(1)], async () => null, () => undefined);
    expect(await a.touched(async () => page, async () => ({}), () => undefined)).toBe("all");
    const b = new ActivityWatch("c");
    await b.touched(async () => [tx(1)], async () => null, () => undefined);
    expect(await b.touched(async () => [tx(2), tx(1)], async () => null, () => undefined)).toBe("all");
    const c = new ActivityWatch("c");
    await c.touched(async () => [tx(1)], async () => null, () => undefined);
    expect(await c.touched(async () => [tx(2, "close_auction"), tx(1)], async () => ({ rescue_id: 99 }), () => undefined)).toBe("all");
  });
});
