// A steward gets its top-up ready while the auction runs, and never sends two EVM transactions from one
// home at once (two markets on one chain share its nonce).
import { describe, it, expect } from "vitest";
import { serialWrite } from "../src/steward.js";

const tick = () => new Promise((r) => setTimeout(r, 5));

describe("one transaction at a time per home and chain", () => {
  it("writes on the same home run one after another, in order", async () => {
    const log: string[] = [];
    const job = (n: string) => async () => {
      log.push(`start ${n}`);
      await tick();
      log.push(`end ${n}`);
      return n;
    };
    const out = await Promise.all([serialWrite("11155111:0xa", job("mint")), serialWrite("11155111:0xa", job("approve")), serialWrite("11155111:0xa", job("supply"))]);
    expect(out).toEqual(["mint", "approve", "supply"]);
    expect(log).toEqual(["start mint", "end mint", "start approve", "end approve", "start supply", "end supply"]);
  });
  it("a failed write doesn't block the next one", async () => {
    await expect(serialWrite("1:0xb", async () => { throw new Error("reverted"); })).rejects.toThrow("reverted");
    expect(await serialWrite("1:0xb", async () => "next")).toBe("next");
  });
  it("different chains (or homes) don't wait for each other", async () => {
    const log: string[] = [];
    const slow = serialWrite("8453:0xc", async () => { await tick(); await tick(); log.push("base"); });
    const fast = serialWrite("421614:0xc", async () => { log.push("arb"); });
    await Promise.all([slow, fast]);
    expect(log).toEqual(["arb", "base"]);
  });
});
