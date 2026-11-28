import { describe, it, expect } from "vitest";
import { settleGraceS } from "../src/steward.js";
import { recordingChains } from "../src/recorder.js";

// Base mainnet is real money like Ethereum mainnet; Base Sepolia is a testnet.
describe("Base chains", () => {
  it("gives a late buy-back the same 30-minute grace on Base mainnet as on Ethereum", () => {
    expect(settleGraceS(undefined, "base")).toBe(1800);
    expect(settleGraceS(undefined, "ethereum")).toBe(1800);
    expect(settleGraceS(undefined, "base-sepolia")).toBe(0);
    expect(settleGraceS("60", "base")).toBe(60);
  });
  it("labels Base runs as real funds and Base Sepolia runs as testnet", () => {
    expect(recordingChains("app.usestead.near", 8453)).toMatchObject({ evmChain: "base", label: expect.stringContaining("Real funds") });
    expect(recordingChains("multi.steadfi.testnet", 84532)).toMatchObject({ evmChain: "base-sepolia" });
    expect(recordingChains("multi.steadfi.testnet", 84532).label).not.toContain("Real funds");
  });
});

describe("run labels", () => {
  it("never calls a Base run a local fork, and says when funds are real", async () => {
    const label = async (evm: string) => {
      process.env.STEAD_EVM = evm;
      const { vi } = await import("vitest");
      vi.resetModules();
      return (await import("../src/log.js")).DEMO_LABEL;
    };
    expect(await label("base")).toMatch(/Base MAINNET, real funds/);
    expect(await label("base-sepolia")).toMatch(/Base Sepolia testnet/);
    expect(await label("base-sepolia")).not.toMatch(/fork/);
    expect(await label("fork")).toMatch(/local fork/);
    delete process.env.STEAD_EVM;
  });
});
