import { describe, it, expect, vi, afterEach } from "vitest";
import { settleGraceS, intentsCapitalOn } from "../src/steward.js";
import { recordingChains } from "../src/recorder.js";
import { explorerLink } from "../src/trailcheck.js";
import { chainByKey, chainById } from "../src/chains.js";
import { positionGasLimit, payoutTransferGas, homeTransferGas, ARBITRUM_L1_ALLOWANCE, POSITION_GAS } from "../src/gaslimits.js";

// Arbitrum One is real money like Ethereum and Base; Arbitrum Sepolia is a testnet.
const load = async (evm: string) => {
  process.env.STEAD_EVM = evm;
  vi.resetModules();
  return import("../src/config.js");
};
afterEach(() => {
  delete process.env.STEAD_EVM;
  vi.resetModules();
});

describe("Arbitrum sides of the bots", () => {
  it("STEAD_EVM=arbitrum reads Arbitrum One's Aave book, chain id and public nodes only", async () => {
    const c = await load("arbitrum");
    expect(c.cfg.evm).toBe("arbitrum");
    expect(c.cfg.chainId).toBe(42161);
    expect(c.REAL_FUNDS).toBe(true);
    expect(c.cfg.aave.pool.toLowerCase()).toBe("0x794a61358d6845594f94dc1db02a252b5b4814ad");
    expect(c.cfg.aave.wethGateway?.toLowerCase()).toBe("0x5283beced7adf6d003225c13896e536f2d4264ff");
    expect(c.cfg.evmFallback.length).toBeGreaterThan(0);
    for (const u of c.cfg.evmFallback) expect(u).toMatch(/arb|42161/);
    for (const u of c.cfg.evmFallback) expect(u).not.toMatch(/sepolia|base|eth\b|ethereum/);
  });
  it("STEAD_EVM=arbitrum-sepolia reads Arbitrum Sepolia's book (Aave's test WETH gateway) and is not real funds", async () => {
    const c = await load("arbitrum-sepolia");
    expect(c.cfg.chainId).toBe(421614);
    expect(c.REAL_FUNDS).toBe(false);
    expect(c.cfg.aave.pool.toLowerCase()).toBe("0xbfc91d59fdaa134a4ed45f7b584caf96d7792eff");
    expect(c.cfg.aave.wethGateway?.toLowerCase()).toBe("0x20040a64612555042335926d72b4e5f667a67fa1");
    for (const u of c.cfg.evmFallback) {
      // an Arbitrum Sepolia node, named for the chain or by its chain id (thirdweb's 421614.rpc…)
      expect(u).toMatch(/arb|421614/);
      expect(u).toMatch(/sepolia|421614/);
      expect(u).not.toMatch(/base|ethereum|eth-|mainnet/);
    }
  });
  it("gives a late buy-back the 30-minute grace on Arbitrum One, none on Arbitrum Sepolia", () => {
    expect(settleGraceS(undefined, "arbitrum")).toBe(1800);
    expect(settleGraceS(undefined, "arbitrum-sepolia")).toBe(0);
  });
  it("lets a steward buy its share through NEAR Intents on Arbitrum One (NEAR mainnet, WETH, opted in) only", () => {
    expect(intentsCapitalOn("arbitrum", "mainnet", "WETH", true)).toBe(true);
    expect(intentsCapitalOn("arbitrum-sepolia", "testnet", "WETH", true)).toBe(false);
    expect(intentsCapitalOn("arbitrum", "mainnet", "WETH", false)).toBe(false);
  });
  it("labels Arbitrum One runs as real funds and Arbitrum Sepolia runs as testnet, never a local fork", async () => {
    expect(recordingChains("app.usestead.near", 42161)).toMatchObject({ evmChain: "arbitrum", label: expect.stringContaining("Real funds") });
    expect(recordingChains("multi.steadfi.testnet", 421614)).toMatchObject({ evmChain: "arbitrum-sepolia" });
    expect(recordingChains("multi.steadfi.testnet", 421614).label).not.toMatch(/Real funds|fork/);
    process.env.STEAD_EVM = "arbitrum";
    vi.resetModules();
    expect((await import("../src/log.js")).DEMO_LABEL).toMatch(/Arbitrum MAINNET, real funds/);
    process.env.STEAD_EVM = "arbitrum-sepolia";
    vi.resetModules();
    const l = (await import("../src/log.js")).DEMO_LABEL;
    expect(l).toMatch(/Arbitrum Sepolia testnet/);
    expect(l).not.toMatch(/fork/);
  });
  it("links Arbitrum transactions to Arbiscan, and both chains are in the registry", () => {
    expect(explorerLink("arbitrum", "0xabc")).toBe("https://arbiscan.io/tx/0xabc");
    expect(chainByKey("arbitrum-sepolia")).toMatchObject({ id: 421614, testnet: true, explorer: { host: "sepolia.arbiscan.io" } });
    expect(chainById(42161)?.key).toBe("arbitrum");
  });
});

describe("gas limits per chain", () => {
  it("adds the L1 allowance on Arbitrum One and Arbitrum Sepolia only", () => {
    for (const name of Object.keys(POSITION_GAS)) {
      expect(positionGasLimit(name, 8453)).toBe(POSITION_GAS[name]);
      expect(positionGasLimit(name, 1)).toBe(POSITION_GAS[name]);
      expect(positionGasLimit(name, 42161)).toBe(POSITION_GAS[name] + ARBITRUM_L1_ALLOWANCE);
      expect(positionGasLimit(name, 421614)).toBe(POSITION_GAS[name] + ARBITRUM_L1_ALLOWANCE);
    }
    // an ETH transfer: 21,000 is too little on Arbitrum (it estimated 22,135 on 2026-11-30)
    expect(positionGasLimit("sweep_eth", 42161)).toBeGreaterThan(22_135n);
    expect(homeTransferGas("native", 42161)).toBeGreaterThan(22_135n);
    expect(homeTransferGas("native", 8453)).toBe(21_000n);
    expect(homeTransferGas("erc20", 42161)).toBe(70_000n + ARBITRUM_L1_ALLOWANCE);
    expect(homeTransferGas("erc20", 421614)).toBe(250_000n + ARBITRUM_L1_ALLOWANCE);
    expect(payoutTransferGas(42161)).toBe(70_000n + ARBITRUM_L1_ALLOWANCE);
    expect(payoutTransferGas(8453)).toBe(70_000n);
  });
  it("a payout of Aave's test DAI on Sepolia fits its limit (measured 142,068 gas; 70k ran out of gas in a loop)", () => {
    expect(payoutTransferGas(11155111)).toBeGreaterThan(142_068n);
    expect(homeTransferGas("erc20", 11155111)).toBeGreaterThan(142_068n);
    expect(payoutTransferGas(84532)).toBeGreaterThan(142_068n);
    // real tokens on mainnet stay tight (the recipient pays limit x fee for a batched payout)
    expect(payoutTransferGas(1)).toBe(70_000n);
  });
  it("never goes above the market's gas cap", () => {
    expect(positionGasLimit("withdraw_eth", 42161, 450_000n)).toBe(450_000n);
    expect(positionGasLimit("approve", 42161, 450_000n)).toBe(90_000n + ARBITRUM_L1_ALLOWANCE);
  });
  it("refuses a transaction kind it has no limit for", () => {
    expect(() => positionGasLimit("selfdestruct", 42161)).toThrow(/no gas limit/);
  });
});

describe("Arbitrum replays without an explorer", () => {
  it("Arbitrum tokens are named from the registry (their public Blockscout refuses scripts)", async () => {
    const { knownSymbol } = await import("../src/chains.js");
    expect(knownSymbol("0x1df462e2712496373a347f8ad10802a5e95f053d")).toBe("WETH");
    expect(knownSymbol("0x75faf114eafb1bdbe2f0316df893fd58ce46aa4d")).toBe("USDC");
    expect(knownSymbol("0xAF88D065E77C8CC2239327C5EDB3A432268E5831")).toBe("USDC");
  });
  it("no Blockscout is configured for Arbitrum, so a recording never asks Sepolia's explorer for it", async () => {
    const { BLOCKSCOUT_BY_CHAIN } = await import("../src/chainread.js");
    expect(BLOCKSCOUT_BY_CHAIN[42161]).toBeUndefined();
    expect(BLOCKSCOUT_BY_CHAIN[421614]).toBeUndefined();
  });
});
