// A swarm steward's settings file, and that the key in it signs for its own account only.
import { afterEach, describe, expect, it, vi } from "vitest";
import { KeyPair } from "near-api-js";
import { swarmEnvFile } from "../src/swarmmsg.js";

describe("the swarm steward's settings file", () => {
  it("names the account, the strategy and MPC signing, and carries no EVM key", () => {
    const f = swarmEnvFile({ account: "alice-patient.swarm.steadfi.testnet", strategy: "patient", privateKey: "ed25519:x" });
    expect(f).toContain("STEWARD_ACCOUNT=alice-patient.swarm.steadfi.testnet");
    expect(f).toContain("STEWARD_STRATEGY=patient");
    expect(f).toContain("STEWARD_SIGNER=mpc");
    expect(f).toContain("NEAR_NETWORK=testnet");
    expect(f).not.toMatch(/EVM_KEY/);
  });
});

describe("the Sepolia market option", () => {
  it("names sepolia-demo, Sepolia market 1 and minting at start, and no multi-market or ETH top-up settings", () => {
    const f = swarmEnvFile({ account: "bob-deep.swarm.steadfi.testnet", strategy: "deep", privateKey: "ed25519:x", contract: "sepolia-demo.steadfi.testnet" });
    expect(f).toContain("NEAR_CONTRACT_ID=sepolia-demo.steadfi.testnet");
    expect(f).toContain("STEAD_EVM=sepolia");
    expect(f).toContain("STEAD_MARKET_ID=1");
    expect(f).toContain("STEWARD_FUND_ON_START=true");
    expect(f).not.toMatch(/STEAD_MARKETS=|STEWARD_TOPUP_FROM_ETH/);
  });
  it("refuses a contract the swarm doesn't join", () => {
    expect(() => swarmEnvFile({ account: "a-deep.swarm.steadfi.testnet", strategy: "deep", privateKey: "ed25519:x", contract: "steadfi.testnet" as any })).toThrow(/one of/);
  });
});

describe("NEAR_PRIVATE_KEY", () => {
  afterEach(() => {
    delete process.env.NEAR_PRIVATE_KEY;
    delete process.env.STEWARD_ACCOUNT;
    delete process.env.NEAR_CREDENTIALS_DIR;
    vi.resetModules();
  });
  it("is used for STEWARD_ACCOUNT and never for another account", async () => {
    const key = KeyPair.fromRandom("ed25519").toString();
    process.env.NEAR_PRIVATE_KEY = key;
    process.env.STEWARD_ACCOUNT = "alice-patient.swarm.steadfi.testnet";
    process.env.NEAR_CREDENTIALS_DIR = "/nonexistent-stead-test"; // never read this machine's real keys
    vi.resetModules();
    const { nearKey } = await import("../src/config.js");
    expect(nearKey("alice-patient.swarm.steadfi.testnet")).toBe(key);
    expect(() => nearKey("reporter.steadfi.testnet")).toThrow(/no NEAR credentials|ENOENT/);
  });
});

describe("status reports switch", () => {
  it("are on by default on testnet, off on mainnet, and follow STEWARD_REPORTS when it is set", async () => {
    const { reportsOn } = await import("../src/swarmrun.js");
    const none = () => undefined;
    expect(reportsOn(none, "testnet")).toBe(true);
    expect(reportsOn(none, "mainnet")).toBe(false);
    expect(reportsOn(() => "off", "testnet")).toBe(false);
    expect(reportsOn(() => "on", "mainnet")).toBe(true);
  });
});

describe("the chain from a swarm steward's settings file", () => {
  afterEach(() => {
    delete process.env.STEAD_ENV_FILE;
    vi.resetModules();
  });
  it("STEAD_EVM in the file named by STEAD_ENV_FILE picks the chain (else the local fork)", async () => {
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const f = join(mkdtempSync(join(tmpdir(), "stead-swarm-")), ".env.swarm");
    writeFileSync(f, "STEAD_EVM=sepolia\nNEAR_NETWORK=testnet\n");
    const saved = process.env.STEAD_EVM;
    delete process.env.STEAD_EVM;
    try {
      process.env.STEAD_ENV_FILE = f;
      vi.resetModules();
      expect((await import("../src/config.js")).cfg.evm).toBe("sepolia");
      writeFileSync(f, "NEAR_NETWORK=testnet\n");
      vi.resetModules();
      expect((await import("../src/config.js")).cfg.evm).toBe("fork");
    } finally {
      if (saved !== undefined) process.env.STEAD_EVM = saved;
    }
  });
});
