import { describe, it, expect } from "vitest";
import { routingPlan, nodeOrder, hostOf } from "../src/rpcs.js";

const keys: Record<string, string> = {
  DRPC_NEAR_MAINNET_URL: "https://lb.drpc.live/near/KM",
  DRPC_NEAR_TESTNET_URL: "https://lb.drpc.live/near-testnet/KT",
  BLOCKPI_NEAR_MAINNET_URL: "https://near.blockpi.network/v1/rpc/BPN",
  ALLTHATNODE_NEAR_MAINNET_URL: "https://near-mainnet.g.allthatnode.com/archive/json_rpc/ATN",
  ALCHEMY_MAINNET_KEY: "https://eth-mainnet.g.alchemy.com/v2/AM",
  ALCHEMY_TESTNET_KEY: "https://eth-sepolia.g.alchemy.com/v2/AT",
  BLOCKPI_ETHEREUM_MAINNET_URL: "https://ethereum.blockpi.network/v1/rpc/BPE",
  ALLTHATNODE_ETHEREUM_SEPOLIA_URL: "https://ethereum-sepolia.g.allthatnode.com/full/evm/ATS",
};
const plan = routingPlan((n) => keys[n]);
const list = (k: string) => plan[k].split(",");

describe("RPC routing from the provider keys", () => {
  it("NEAR mainnet: dRPC first for reads, BlockPI first for transactions, then All That Node, FastNEAR, dRPC public", () => {
    expect(plan.MAINNET_NEAR_RPC_URL).toBe(keys.DRPC_NEAR_MAINNET_URL);
    // transactions through BlockPI (returns long calls such as MPC signatures; dRPC doesn't)
    expect(plan.MAINNET_NEAR_TX_RPC_URL).toBe(keys.BLOCKPI_NEAR_MAINNET_URL);
    expect(list("MAINNET_NEAR_RPC_FALLBACK")).toEqual([keys.BLOCKPI_NEAR_MAINNET_URL, keys.ALLTHATNODE_NEAR_MAINNET_URL, "https://rpc.mainnet.fastnear.com", "https://near.drpc.org"]);
  });
  it("NEAR testnet: the testnet dRPC key, then public testnet nodes, never a mainnet node", () => {
    expect(plan.NEAR_RPC_URL).toBe(keys.DRPC_NEAR_TESTNET_URL);
    // transactions go through a node that returns long calls (MPC signatures): not dRPC
    expect(plan.NEAR_TX_RPC_URL).toBe("https://rpc.testnet.fastnear.com");
    for (const u of list("NEAR_RPC_FALLBACK")) expect(u).toMatch(/testnet/);
    expect(plan.NEAR_RPC_FALLBACK).not.toContain("KM");
  });
  it("EVM mainnets: Alchemy's mainnet app, then BlockPI, then public nodes", () => {
    expect(plan.MAINNET_RPC_URL).toBe("https://eth-mainnet.g.alchemy.com/v2/AM");
    expect(plan.BASE_RPC_URL).toBe("https://base-mainnet.g.alchemy.com/v2/AM");
    expect(plan.ARBITRUM_RPC_URL).toBe("https://arb-mainnet.g.alchemy.com/v2/AM");
    expect(list("ARBITRUM_RPC_FALLBACK")[0]).toBe("https://arbitrum.blockpi.network/v1/rpc/BPE");
    expect(list("BASE_RPC_FALLBACK")[0]).toBe("https://base.blockpi.network/v1/rpc/BPE");
    expect(list("MAINNET_RPC_FALLBACK")[0]).toBe("https://ethereum.blockpi.network/v1/rpc/BPE");
  });
  it("EVM testnets: Alchemy's testnet app; BlockPI backs Base and Arbitrum Sepolia, All That Node backs Sepolia", () => {
    expect(plan.SEPOLIA_RPC_URL).toBe("https://eth-sepolia.g.alchemy.com/v2/AT");
    expect(plan.BASE_SEPOLIA_RPC_URL).toBe("https://base-sepolia.g.alchemy.com/v2/AT");
    expect(plan.ARBITRUM_SEPOLIA_RPC_URL).toBe("https://arb-sepolia.g.alchemy.com/v2/AT");
    expect(list("SEPOLIA_RPC_FALLBACK")[0]).toBe(keys.ALLTHATNODE_ETHEREUM_SEPOLIA_URL);
    expect(plan.SEPOLIA_RPC_FALLBACK).not.toContain("blockpi");
    expect(list("BASE_SEPOLIA_RPC_FALLBACK")[0]).toBe("https://base-sepolia.blockpi.network/v1/rpc/BPE");
    expect(list("ARBITRUM_SEPOLIA_RPC_FALLBACK")[0]).toBe("https://arbitrum-sepolia.blockpi.network/v1/rpc/BPE");
  });
  it("never puts a mainnet key in a testnet list or a testnet key in a mainnet list", () => {
    for (const k of ["SEPOLIA_RPC_URL", "SEPOLIA_RPC_FALLBACK", "BASE_SEPOLIA_RPC_URL", "BASE_SEPOLIA_RPC_FALLBACK", "ARBITRUM_SEPOLIA_RPC_URL", "ARBITRUM_SEPOLIA_RPC_FALLBACK", "NEAR_RPC_URL", "NEAR_RPC_FALLBACK"])
      expect(plan[k]).not.toMatch(/\/AM$|\/AM,|KM|BPN|ATN/);
    for (const k of ["MAINNET_RPC_URL", "MAINNET_RPC_FALLBACK", "BASE_RPC_URL", "BASE_RPC_FALLBACK", "ARBITRUM_RPC_URL", "ARBITRUM_RPC_FALLBACK", "MAINNET_NEAR_RPC_URL", "MAINNET_NEAR_RPC_FALLBACK"])
      expect(plan[k]).not.toMatch(/\/AT$|\/AT,|KT|ATS/);
  });
  it("sets nothing for a provider whose key is missing (the code's public defaults apply)", () => {
    expect(routingPlan(() => undefined)).toEqual({});
  });
  it("a key with a stray space or newline is trimmed: the node URLs never carry it (Alchemy answered 401)", () => {
    const p = routingPlan((n) => (n === "ALCHEMY_MAINNET_KEY" ? "AM    \n" : n === "ALCHEMY_TESTNET_KEY" ? "  AT" : undefined));
    for (const v of Object.values(p)) expect(v).not.toMatch(/\s|%20/);
    expect(p.ARBITRUM_RPC_URL).toMatch(/alchemy\.com\/v2\/AM$/);
    expect(routingPlan((n) => (n === "ALCHEMY_MAINNET_KEY" ? "   " : undefined))).toEqual({});
  });
});

describe("node order", () => {
  const nodes = [{ url: "a" }, { url: "b" }, { url: "c" }];
  it("asks the main node first, skips a resting one, and uses all when every node rests", () => {
    expect(nodeOrder(nodes, new Map(), 0).map((n) => n.url)).toEqual(["a", "b", "c"]);
    expect(nodeOrder(nodes, new Map([["a", 100]]), 50).map((n) => n.url)).toEqual(["b", "c"]);
    expect(nodeOrder(nodes, new Map([["a", 100]]), 100).map((n) => n.url)).toEqual(["a", "b", "c"]);
    expect(nodeOrder(nodes, new Map([["a", 9], ["b", 9], ["c", 9]]), 1).map((n) => n.url)).toEqual(["a", "b", "c"]);
  });
  it("prints only a node's host, never the key in its path", () => {
    expect(hostOf("https://lb.drpc.live/near/SECRET")).toBe("lb.drpc.live");
  });
});
