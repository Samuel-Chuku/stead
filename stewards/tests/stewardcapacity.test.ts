// A steward serving several markets sets its risk limit per collateral token; one number still applies to all.
import { describe, it, expect } from "vitest";
import { capacityFor } from "../src/steward.js";

describe("steward capacity per collateral token", () => {
  it("one number applies to every market, as before", () => {
    expect(capacityFor("0.016", "WETH")).toBe(0.016);
    expect(capacityFor("0.016", "LINK")).toBe(0.016);
  });
  it("a list sets each token's limit, so an ETH-sized limit never caps a LINK market", () => {
    const spec = "WETH:0.016, LINK:40,wbtc:0.01";
    expect(capacityFor(spec, "WETH")).toBe(0.016);
    expect(capacityFor(spec, "LINK")).toBe(40);
    expect(capacityFor(spec, "WBTC")).toBe(0.01);
  });
  it("a token missing from the list, or no setting, has no configured limit", () => {
    expect(capacityFor("WETH:0.016", "LINK")).toBeUndefined();
    expect(capacityFor(undefined, "WETH")).toBeUndefined();
    expect(capacityFor("", "WETH")).toBeUndefined();
  });
  it("an unreadable value is no limit, never NaN", () => {
    expect(capacityFor("abc", "WETH")).toBeUndefined();
    expect(capacityFor("LINK:x", "LINK")).toBeUndefined();
  });
});
