import { describe, it, expect } from "vitest";
import { usableFeedList, FEED_MAX_AGE_MS, SharedRescues } from "../src/rescues.js";

const NOW = 1_800_000_000_000;
const body = (o: object = {}) => ({ version: 1, contract: "c.testnet", atMs: NOW - 1000, height: 1, rescues: [{ id: 4, state: "auction" }], ...o });

describe("the stewards' shared rescue list", () => {
  it("is used when it is for this contract, well formed and fresh", () => {
    expect(usableFeedList(body(), "c.testnet", NOW)).toEqual([{ id: 4, state: "auction" }]);
  });
  it("is refused when stale, for another contract, malformed, or dated in the future", () => {
    expect(usableFeedList(body({ atMs: NOW - FEED_MAX_AGE_MS - 1 }), "c.testnet", NOW)).toBeNull();
    expect(usableFeedList(body({ contract: "other.testnet" }), "c.testnet", NOW)).toBeNull();
    expect(usableFeedList(body({ rescues: "x" }), "c.testnet", NOW)).toBeNull();
    expect(usableFeedList({ error: "first read still running" }, "c.testnet", NOW)).toBeNull();
    expect(usableFeedList(body({ atMs: NOW + 60_000 }), "c.testnet", NOW)).toBeNull();
    expect(usableFeedList(null, "c.testnet", NOW)).toBeNull();
  });
  it("falls back to NEAR when the feed is down, answers an error or is stale", async () => {
    const down = new SharedRescues("c.testnet", "https://feed", (async () => { throw new Error("ECONNREFUSED"); }) as any);
    const near: number[] = [];
    (down.cursor as any).read = async () => (near.push(1), [{ id: 9, state: "open" }]);
    expect(await down.read()).toEqual([{ id: 9, state: "open" }]);
    const stale = new SharedRescues("c.testnet", "https://feed", (async () => ({ ok: true, json: async () => body({ atMs: 0 }) })) as any);
    (stale.cursor as any).read = async () => (near.push(1), []);
    await stale.read();
    const err = new SharedRescues("c.testnet", "https://feed", (async () => ({ ok: false, json: async () => ({}) })) as any);
    (err.cursor as any).read = async () => (near.push(1), []);
    await err.read();
    expect(near.length).toBe(3);
    expect([down.stats, stale.stats, err.stats].every((s) => s.near === 1 && s.feed === 0)).toBe(true);
  });
  it("reads the feed, not NEAR, while the feed answers fresh", async () => {
    const asked: string[] = [];
    const s = new SharedRescues("c.testnet", "https://feed/", (async (u: string) => (asked.push(u), { ok: true, json: async () => ({ ...body(), atMs: Date.now() }) })) as any);
    (s.cursor as any).read = async () => { throw new Error("must not ask NEAR"); };
    expect((await s.read()).map((r) => r.id)).toEqual([4]);
    expect(asked).toEqual(["https://feed/rescues/c.testnet.json"]);
    expect(s.stats).toEqual({ feed: 1, near: 0 });
  });
  it("without a feed address, reads NEAR as before", async () => {
    const s = new SharedRescues("c.testnet", undefined, (async () => { throw new Error("must not fetch"); }) as any);
    (s.cursor as any).read = async () => [];
    await s.read();
    expect(s.stats).toEqual({ feed: 0, near: 1 });
  });
});
