// A steward in live treasury mode (mainnet): a won top-up first brings its funds to the market's chain,
// then deposits; nothing is deposited until they arrive; a move is never sent twice. Each test fails
// when its rule breaks.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { generatePrivateKey } from "viem/accounts";
import { http } from "viem";

const ev = vi.hoisted(() => ({ order: [] as string[], moveState: "delivered" as string, holds: 0n, moved: new Map<string, number>() }));
vi.hoisted(() => {
  process.env.NEAR_NETWORK = "mainnet";
  process.env.NEAR_CONTRACT_ID = "app.usestead.near";
});
const E15 = 10n ** 15n;

vi.mock("../src/near.js", () => ({
  NEAR: 10n ** 24n,
  TGAS: 10n ** 12n,
  view: vi.fn(async (method: string) => {
    if (method === "get_params") return { topup_deadline_ns: "180000000000" };
    if (method === "get_position") return { evm_address: "0x00000000000000000000000000000000000000aa" };
    if (method === "get_verify_config") return { markets: [2] };
    throw new Error(`unexpected view ${method}`);
  }),
  viewAt: vi.fn(),
  viewReport: vi.fn(() => ""),
  call: vi.fn(async () => ({ hash: "near-tx", events: [] })),
}));
vi.mock("../src/market.js", async (orig) => ({
  ...(await orig<typeof import("../src/market.js")>()),
  marketAssets: vi.fn(async () => ({ collateral: "0x82af49447d8a07e3bd95bd0d56f35241523fbab1", debt: "0xaf88d065e77c8cc2239327c5edb3a432268e5831", cDec: 18, dDec: 6, cSym: "WETH", dSym: "USDC", gasCap: "650000", ltBps: 8400 })),
}));
vi.mock("../src/treasuryio.js", async (orig) => ({
  ...(await orig<typeof import("../src/treasuryio.js")>()),
  survey: vi.fn(async (_who: unknown, need: { accept: string[]; units: bigint }) => {
    ev.order.push("survey");
    const have = ev.holds >= need.units;
    return {
      need,
      inventory: { at: 0, units: { "arbitrum:ETH": ev.holds }, unread: [] },
      plans: have
        ? [{ kind: "have", steps: [], covers: need.units, costBps: 0, ms: 35_000, feasible: true, why: "holds it already" }]
        : [{ kind: "move", steps: [{ do: "move", from: "base:ETH", via: "unwrap", to: "arbitrum:ETH", amountIn: need.units, amountOut: need.units, costBps: 115, usd: 10, seconds: 34 }], covers: need.units, costBps: 115, ms: 120_000, feasible: true, why: "unwrap, then base:ETH → arbitrum:ETH" }],
      capacity: 6n * E15,
      quotes: [],
      noRoute: [],
      time: { aiReserve: 0 },
    };
  }),
}));
vi.mock("../src/mover.js", async (orig) => ({
  ...(await orig<typeof import("../src/mover.js")>()),
  executeMove: vi.fn(async (req: { key: string; from: string; to: string; amountOut: bigint }) => {
    ev.order.push(`move ${req.key} ${req.amountOut}`);
    ev.moved.set(req.key, (ev.moved.get(req.key) ?? 0) + 1);
    if (ev.moveState === "delivered") ev.holds += req.amountOut;
    return { key: req.key, at: "", state: ev.moveState, from: req.from, to: req.to, amountOut: String(req.amountOut) };
  }),
}));
vi.mock("../src/moverio.js", () => ({ realMoveDeps: vi.fn(() => ({})) }));
vi.mock("../src/fork.js", async (orig) => ({
  ...(await orig<typeof import("../src/fork.js")>()),
  write: vi.fn(async (_w: unknown, _a: unknown, _abi: unknown, fn: string, _args: unknown[], onSent?: (h: string) => void) => {
    ev.order.push(`write ${fn}`);
    onSent?.("0xtopup");
    return "0xtopup";
  }),
}));

const { Steward } = await import("../src/steward.js");
const pub = {
  getBalance: vi.fn(async () => ev.holds),
  getGasPrice: vi.fn(async () => 40_000_000n),
  readContract: vi.fn(async () => 0n),
};
const x = { evm: "arbitrum", chainId: 42161, marketId: 2, realChain: true, realFunds: true, book: "arbitrum", aave: { pool: "0x794a61358D6845594F94dc1DB02A252b5b4814aD", oracle: "0xb56c2F0B653B2e0b10C9b928C8580Ac5Df02C7C7", wethGateway: "0x5283BEcEd7ADF6D003225C13896E536f2D4264FF" }, pub, chain: { id: 42161 }, transport: () => http("http://127.0.0.1:9") } as never;
const won = () => ({ id: 21, position_id: 7, state: "top_up_pending", topup_deadline: String(BigInt(Date.now() + 180_000) * 1_000_000n), members: [{ steward: "deep.usestead.near", confirmed: false, share_units: String(6n * E15), premium_bps: 150 }] });
const topUp = (s: InstanceType<typeof Steward>, r = won()) => (s as unknown as { onTopUp(r: unknown): Promise<void> }).onTopUp(r);

beforeEach(() => {
  Object.assign(ev, { order: [], moveState: "delivered", holds: 0n, moved: new Map() });
  process.env.STEWARD_ACCOUNT = "deep.usestead.near";
  process.env.STEWARD_EVM_KEY = generatePrivateKey();
  process.env.STEWARD_TOPUP_FROM_ETH = "true";
  process.env.STEWARD_TREASURY = "live";
});

describe("live treasury on a won top-up", () => {
  it("brings the funds to Arbitrum first, then deposits through the gateway", async () => {
    await topUp(new Steward("deep", x));
    const move = ev.order.findIndex((o) => o.startsWith("move"));
    const dep = ev.order.indexOf("write depositETH");
    expect(move).toBeGreaterThanOrEqual(0);
    expect(dep).toBeGreaterThan(move);
  });
  it("a home with no ETH on Arbitrum buys its gas reserve with the share", async () => {
    await topUp(new Steward("deep", x));
    expect(ev.order.find((o) => o.startsWith("move"))).toBe(`move rescue-21:topup:base:ETH+unwrap ${6n * E15 + 10n ** 14n}`);
  });
  it("nothing is deposited until the funds arrive; the retry waits on the same move, never a new one", async () => {
    ev.moveState = "timeout";
    const s = new Steward("deep", x);
    await expect(topUp(s)).rejects.toThrow(/not delivered/);
    expect(ev.order).not.toContain("write depositETH");
    ev.moveState = "delivered";
    await topUp(s);
    expect([...ev.moved.keys()]).toEqual(["rescue-21:topup:base:ETH+unwrap"]);
    expect(ev.order).toContain("write depositETH");
  });
  it("a steward that already holds enough on Arbitrum moves nothing", async () => {
    ev.holds = 7n * E15;
    await topUp(new Steward("deep", x));
    expect(ev.order.some((o) => o.startsWith("move"))).toBe(false);
    expect(ev.order).toContain("write depositETH");
  });
  it("without STEWARD_TREASURY=live nothing is surveyed or moved (today's behaviour)", async () => {
    process.env.STEWARD_TREASURY = "dry";
    ev.holds = 7n * E15;
    await topUp(new Steward("deep", x));
    expect(ev.order.some((o) => o === "survey" || o.startsWith("move"))).toBe(false);
  });
});
