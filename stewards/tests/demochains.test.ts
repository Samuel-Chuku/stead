// The demo on chains other than Sepolia: where its tokens come from, and the gas it asks the
// contract to sign with (never above the market's caps, or the contract refuses).
import { describe, expect, it } from "vitest";
import { evmGasFor, tokenSource } from "../src/demorun.js";

const WETH = "0x4200000000000000000000000000000000000006";
describe("demo tokens per chain", () => {
  it("WETH is wrapped, never minted, even where a faucet exists", () => {
    expect(tokenSource(WETH.toUpperCase().replace("0X", "0x"), { weth: WETH, faucet: "0xfa" })).toBe("wrap");
  });
  it("Sepolia's test tokens come from the faucet", () => {
    expect(tokenSource("0xlink", { weth: WETH, faucet: "0xfa" })).toBe("faucet");
  });
  it("a chain with no faucet has no source for its debt token (the run's own borrows only)", () => {
    expect(tokenSource("0xusdc", { weth: WETH })).toBe("none");
  });
});

describe("demo gas", () => {
  it("stays at the usual amounts under generous caps", () => {
    expect(evmGasFor({ gas_limit_cap: "800000", max_fee_cap: "2000000000" })).toEqual({ gas_limit: "600000", max_fee_per_gas: "2000000000", max_priority_fee_per_gas: "100000000" });
  });
  it("is cut to the market's caps (Base Sepolia: 500k)", () => {
    expect(evmGasFor({ gas_limit_cap: "500000", max_fee_cap: "50000000" })).toEqual({ gas_limit: "500000", max_fee_per_gas: "50000000", max_priority_fee_per_gas: "50000000" });
  });
});
