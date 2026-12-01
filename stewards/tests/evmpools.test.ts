// A chain whose transfers are read from its RPCs (no Blockscout, or Base, whose explorer refuses
// scripts) must name its Aave Pool, or the aTokens a top-up mints are never watched and the
// recording shows no top-ups (Arbitrum rescues were recorded with no winners before this).
import { describe, expect, it } from "vitest";
import { POOLS } from "../src/evmlogs";
import { BLOCKSCOUT_BY_CHAIN } from "../src/chainread";
import { CHAINS, TOKENS } from "../src/chains";

describe("aToken discovery per chain", () => {
  it("every chain with listed tokens read through its RPCs has an Aave Pool", () => {
    const rpcRead = CHAINS.filter((c) => c.id && TOKENS.some((t) => t.chain === c.key) && (!BLOCKSCOUT_BY_CHAIN[c.id] || c.id === 8453));
    expect(rpcRead.length).toBeGreaterThan(0);
    for (const c of rpcRead) expect(POOLS[c.id!], c.key).toMatch(/^0x[0-9a-fA-F]{40}$/);
  });
  it("names the Arbitrum pools the contracts' markets use", () => {
    expect(POOLS[42161].toLowerCase()).toBe("0x794a61358d6845594f94dc1db02a252b5b4814ad");
    expect(POOLS[421614].toLowerCase()).toBe("0xbfc91d59fdaa134a4ed45f7b584caf96d7792eff");
  });
});
