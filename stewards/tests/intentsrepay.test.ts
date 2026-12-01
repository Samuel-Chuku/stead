// A settling steward short of the repay buys it through NEAR Intents before committing, on mainnet only.
import { describe, it, expect } from "vitest";
import { repayPurchase, USDC_ASSET } from "../src/intents.js";

const base = { have: 56_280_000n, need: 56_390_000n, debtToken: USDC_ASSET[8453].token, chainId: 8453, nearNetwork: "mainnet", optedIn: true, maxUsdc: 100_000_000n };

describe("repay bought through NEAR Intents", () => {
  it("a steward 11 cents short buys the shortfall plus a small margin, never the whole repay", () => {
    expect(repayPurchase(base)).toEqual({ buy: 110_000n + 10_000n });
  });
  it("a large shortfall gets a 1% margin", () => {
    expect(repayPurchase({ ...base, have: 0n, need: 50_000_000n })).toEqual({ buy: 50_500_000n });
  });
  it("nothing is bought when the repay is already in hand", () => {
    expect(repayPurchase({ ...base, have: base.need })).toEqual({ why: "repay already in hand" });
  });
  it("never on testnet, and never for a steward not opted in", () => {
    expect("buy" in repayPurchase({ ...base, nearNetwork: "testnet" })).toBe(false);
    expect("buy" in repayPurchase({ ...base, optedIn: false })).toBe(false);
  });
  it("only Circle's USDC on a chain with a route: another debt token or chain is refused", () => {
    expect(repayPurchase({ ...base, debtToken: "0x0000000000000000000000000000000000000001" })).toEqual({ why: "no NEAR Intents route for this repay token" });
    expect(repayPurchase({ ...base, chainId: 84532 })).toEqual({ why: "no NEAR Intents route for this repay token" });
    expect("buy" in repayPurchase({ ...base, chainId: 1, debtToken: USDC_ASSET[1].token })).toBe(true);
    expect("buy" in repayPurchase({ ...base, chainId: 42161, debtToken: USDC_ASSET[42161].token.toUpperCase().replace("0X", "0x") })).toBe(true);
  });
  it("a purchase above the Intents cap is refused, nothing sent", () => {
    const r = repayPurchase({ ...base, have: 0n, need: 200_000_000n });
    expect("buy" in r).toBe(false);
  });
});
