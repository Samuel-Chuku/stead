import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { liveQuote, NATIVE_ETH_ASSET, type IntentsDeps } from "../src/intents.js";
import { intentsCapitalOn } from "../src/steward.js";

const ids = new Set((JSON.parse(readFileSync(new URL("./fixtures/1click-tokens.json", import.meta.url), "utf8")).tokens as { assetId: string }[]).map((t) => t.assetId));

describe("steward capital through NEAR Intents on Base", () => {
  it("delivers native ETH on the steward's own chain (ids from the 1Click list)", () => {
    expect(NATIVE_ETH_ASSET[8453]).toBe("nep141:base.omft.near");
    expect(NATIVE_ETH_ASSET[1]).toBe("nep141:eth.omft.near");
    for (const id of Object.values(NATIVE_ETH_ASSET)) expect(ids.has(id), id).toBe(true);
  });
  it("asks 1Click for exactly the share, to the steward's address, refunds to its NEAR account", async () => {
    let sent: any;
    const d: IntentsDeps = {
      fetch: (async (_u: string, init: any) => {
        sent = JSON.parse(init.body);
        return { ok: true, json: async () => ({ quote: { depositAddress: "a".repeat(64), amountIn: "21000000", amountInUsd: "21", amountOutUsd: "20.9", timeEstimate: 30, deadline: "x" } }) };
      }) as any,
      nearView: async () => null as any,
      nearCall: async () => "h",
      sleep: async () => {},
      now: () => 0,
    };
    await liveQuote(d, 12_000_000_000_000_000n, "0xB74bd03d25793D67B3c8953fCBfb094427A8d982", "swift.usestead.near", NATIVE_ETH_ASSET[8453]);
    expect(sent).toMatchObject({ swapType: "EXACT_OUTPUT", destinationAsset: "nep141:base.omft.near", amount: "12000000000000000", recipient: "0xb74bd03d25793d67b3c8953fcbfb094427a8d982", refundTo: "swift.usestead.near" });
  });
  it("runs only on Ethereum or Base mainnet, WETH collateral, opted in", () => {
    expect(intentsCapitalOn("base", "mainnet", "WETH", true)).toBe(true);
    expect(intentsCapitalOn("ethereum", "mainnet", "WETH", true)).toBe(true);
    expect(intentsCapitalOn("base-sepolia", "testnet", "WETH", true)).toBe(false); // no testnet: never a real swap there
    expect(intentsCapitalOn("base", "mainnet", "WETH", false)).toBe(false);
    expect(intentsCapitalOn("base", "mainnet", "LINK", true)).toBe(false);
  });
});
