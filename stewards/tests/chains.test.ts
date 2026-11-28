import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { CHAINS, FUNDING_SOURCES, chainByKey, chainById, chainName, txUrl, addressUrl, blockUrl, EXPLORER_HOSTS } from "../src/chains.js";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/1click-tokens.json", import.meta.url), "utf8")) as { tokens: { blockchain: string; symbol: string }[] };
const oneClickChains = new Set(fixture.tokens.map((t) => t.blockchain));

describe("chain registry", () => {
  it("keys and EVM ids are unique", () => {
    expect(new Set(CHAINS.map((c) => c.key)).size).toBe(CHAINS.length);
    const ids = CHAINS.filter((c) => c.id !== null).map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
  it("labels each market's chain by its id, never as Ethereum by default", () => {
    expect(chainName(8453)).toBe("Base");
    expect(chainName(1)).toBe("Ethereum");
    expect(chainName(84532)).toBe("Base Sepolia");
    expect(chainName(999999)).toBe("chain 999999");
  });
  it("links each chain to its own explorer", () => {
    expect(txUrl(chainByKey("base")!, "0xab")).toBe("https://basescan.org/tx/0xab");
    expect(txUrl(chainByKey("ethereum")!, "0xab")).toBe("https://etherscan.io/tx/0xab");
    expect(txUrl(chainByKey("near")!, "Ab1")).toBe("https://nearblocks.io/txns/Ab1");
    expect(addressUrl(chainById(42161)!, "0x1")).toBe("https://arbiscan.io/address/0x1");
    expect(blockUrl(chainByKey("near")!, 1)).toBeNull();
    expect(txUrl(chainByKey("fork")!, "0xab")).toBeNull();
    expect(EXPLORER_HOSTS["basescan.org"]).toBe("Basescan");
  });
  it("every funding source is a chain NEAR Intents serves (1Click token list)", () => {
    for (const k of FUNDING_SOURCES) {
      const c = chainByKey(k)!;
      expect(c.oneClick, k).toBeTruthy();
      expect(oneClickChains.has(c.oneClick!), `${k} → ${c.oneClick}`).toBe(true);
      expect(c.testnet).toBe(false);
    }
  });
  it("every 1Click code in the registry exists in the 1Click list", () => {
    for (const c of CHAINS.filter((c) => c.oneClick)) expect(oneClickChains.has(c.oneClick!), c.key).toBe(true);
  });
});

// Live: each EVM chain's first RPC answers with the registry's chain id. Off by default (no network in tests).
describe.skipIf(!process.env.LIVE)("chain registry (live RPCs)", () => {
  it("every EVM chain's RPC reports its id", async () => {
    for (const c of CHAINS.filter((c) => c.id !== null && c.rpcs.length)) {
      const r = await fetch(c.rpcs[0], { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }) });
      expect(parseInt((await r.json()).result, 16), c.key).toBe(c.id);
    }
  }, 60_000);
});

describe("known tokens", () => {
  it("names each market token, on Base as on Ethereum", async () => {
    const { knownSymbol, TOKENS } = await import("../src/chains.js");
    expect(knownSymbol("0x4200000000000000000000000000000000000006")).toBe("WETH");
    expect(knownSymbol("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913")).toBe("USDC");
    expect(knownSymbol("0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48")).toBe("USDC");
    expect(knownSymbol("0x0000000000000000000000000000000000000001")).toBeUndefined();
    for (const t of TOKENS) expect(t.address).toBe(t.address.toLowerCase());
  });
});
