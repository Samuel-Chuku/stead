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
