// After its bid, a steward on a token market (Pool supply) mints its test tokens and approves the Pool
// during the auction; on a gateway market (ETH straight in) there is nothing to prepare.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { generatePrivateKey } from "viem/accounts";
import { http } from "viem";

const ev = vi.hoisted(() => ({ steps: [] as string[] }));
vi.mock("../src/intents.js", async (orig) => ({
  ...(await orig<typeof import("../src/intents.js")>()),
  sourceCapital: vi.fn(async (_n: string, _w: unknown, _t: unknown, sym: string, units: bigint) => {
    ev.steps.push(`mint ${units} ${sym}`);
    return units;
  }),
}));
vi.mock("../src/fork.js", async (orig) => ({
  ...(await orig<typeof import("../src/fork.js")>()),
  write: vi.fn(async (_w: unknown, _a: unknown, _abi: unknown, fn: string) => {
    ev.steps.push(fn);
    return "0xtx";
  }),
}));

const { Steward } = await import("../src/steward.js");
const ctx = (faucet: boolean, gateway: boolean) =>
  ({
    evm: "sepolia", chainId: 11155111, marketId: 2, realChain: true, realFunds: false, book: "sepolia",
    aave: { pool: "0x0000000000000000000000000000000000000001", oracle: "0x0000000000000000000000000000000000000002", faucet: faucet ? "0x0000000000000000000000000000000000000003" : undefined, wethGateway: gateway ? "0x0000000000000000000000000000000000000004" : undefined },
    pub: { readContract: vi.fn(async () => 0n) }, chain: { id: 11155111 }, transport: () => http("http://127.0.0.1:9"),
  }) as never;
type Prep = { prepareTopup(id: number, a: { collateral: string; cSym: string; cDec: number }, u: bigint): void; prep: Map<number, Promise<void>> };
const LINK = { collateral: "0x0000000000000000000000000000000000000010", cSym: "LINK", cDec: 18 };

beforeEach(() => {
  ev.steps = [];
  process.env.STEWARD_ACCOUNT = "deep.steadfi.testnet";
  process.env.STEWARD_EVM_KEY = generatePrivateKey();
  process.env.STEWARD_TOPUP_FROM_ETH = "true";
});

describe("top-up prepared during the auction", () => {
  it("a LINK market: test tokens minted and the Pool approved right after the bid", async () => {
    const s = new Steward("deep", ctx(true, true)) as unknown as Prep;
    s.prepareTopup(17, LINK, 63n);
    await s.prep.get(17);
    expect(ev.steps).toEqual(["mint 63 LINK", "approve"]);
  });
  it("prepared once per rescue, even after re-bids", async () => {
    const s = new Steward("deep", ctx(true, true)) as unknown as Prep;
    s.prepareTopup(17, LINK, 63n);
    s.prepareTopup(17, LINK, 63n);
    await s.prep.get(17);
    expect(ev.steps.filter((x) => x.startsWith("mint"))).toHaveLength(1);
  });
  it("a WETH market topped up through Aave's gateway: nothing to prepare", async () => {
    const s = new Steward("deep", ctx(true, true)) as unknown as Prep;
    s.prepareTopup(18, { collateral: "0x0000000000000000000000000000000000000011", cSym: "WETH", cDec: 18 }, 10n);
    expect(s.prep.has(18)).toBe(false);
  });
  it("no faucet (real funds): only the approval is prepared", async () => {
    const s = new Steward("deep", ctx(false, false)) as unknown as Prep;
    s.prepareTopup(19, LINK, 63n);
    await s.prep.get(19);
    expect(ev.steps).toEqual(["approve"]);
  });
});
