import { describe, it, expect } from "vitest";
import { MultiKeeper, selectMarkets, listMarkets } from "../src/multikeeper.js";

const fake = (name: string, log: string[], fail = () => false) => ({ tick: async () => { if (fail()) throw new Error(`${name} rpc down`); log.push(name); } });

describe("one keeper process for every market", () => {
  it("ticks every market once per pass, one after another in market order", async () => {
    const log: string[] = [];
    const m = new MultiKeeper(new Map([[1, fake("arb", log)], [0, fake("base", log)]]), 3000);
    await m.pass();
    expect(log).toEqual(["base", "arb"]);
  });
  it("a market whose chain fails backs off on its own; the others are still served in the same pass", async () => {
    const log: string[] = [];
    let down = true;
    const errors: number[] = [];
    const m = new MultiKeeper(new Map([[0, fake("base", log, () => down)], [1, fake("arb", log)]]), 3000, (id) => errors.push(id));
    const t = Date.now();
    await m.pass(t);
    expect(log).toEqual(["arb"]);
    expect(m.failing(0)).toBe(1);
    await m.pass(t); // still backing off: skipped, arb served
    expect(log).toEqual(["arb", "arb"]);
    expect(errors).toEqual([0]);
    down = false;
    await m.pass(t + 120_000); // back-off over: served again, healthy
    expect(log).toEqual(["arb", "arb", "base", "arb"]);
    expect(m.failing(0)).toBe(0);
  });
  it("serves all markets, or only the listed ones", () => {
    const all = [{ id: 0, chainId: 84532 }, { id: 1, chainId: 421614 }, { id: 2, chainId: 11155111 }];
    expect(selectMarkets(all, undefined)).toEqual(all);
    expect(selectMarkets(all, "all")).toEqual(all);
    expect(selectMarkets(all, "1, 2").map((m) => m.id)).toEqual([1, 2]);
    expect(selectMarkets(all, "7")).toEqual([]);
  });
  it("lists the contract's markets until the first id that doesn't exist", async () => {
    const chains = [84532, 421614];
    expect(await listMarkets(async (id) => (id < chains.length ? { chain_id: chains[id] } : null))).toEqual([{ id: 0, chainId: 84532 }, { id: 1, chainId: 421614 }]);
  });
});

describe("each market's chain context", () => {
  it("points at its own chain's Aave and chain id, never another market's", async () => {
    const { chainContext } = await import("../src/chain.js");
    const base = chainContext("base-sepolia", 84532, 0), arb = chainContext("arbitrum-sepolia", 421614, 1);
    expect(base.aave.pool.toLowerCase()).toBe("0x8bab6d1b75f19e9ed9fce8b9bd338844ff79ae27");
    expect(arb.aave.pool.toLowerCase()).toBe("0xbfc91d59fdaa134a4ed45f7b584caf96d7792eff");
    expect(arb.aave.wethGateway?.toLowerCase()).toBe("0x20040a64612555042335926d72b4e5f667a67fa1");
    expect([base.chain.id, arb.chain.id]).toEqual([84532, 421614]);
    expect([base.marketId, arb.marketId]).toEqual([0, 1]);
    expect(arb.realFunds).toBe(false);
    expect(chainContext("arbitrum", 42161, 2).realFunds).toBe(true);
  });
  it("maps a market's chain id to the chain the bots serve, and refuses others", async () => {
    const { evmOfChain } = await import("../src/config.js");
    expect([evmOfChain(1), evmOfChain(8453), evmOfChain(42161), evmOfChain(11155111), evmOfChain(84532), evmOfChain(421614)]).toEqual(["ethereum", "base", "arbitrum", "sepolia", "base-sepolia", "arbitrum-sepolia"]);
    expect(evmOfChain(10)).toBeUndefined(); // Optimism: no address book yet
  });
});
