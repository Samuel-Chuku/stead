// The steward buys the repay it is short of BEFORE it commits to a settlement (here, a takeover), and
// commits only once the USDC is in hand; a failed purchase leaves it uncommitted.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { generatePrivateKey } from "viem/accounts";
import { http } from "viem";

const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const ev = vi.hoisted(() => ({ order: [] as string[], usdc: 0n, deliver: "SUCCESS" as string }));

vi.hoisted(() => {
  process.env.NEAR_NETWORK = "mainnet";
  process.env.NEAR_CONTRACT_ID = "app.usestead.near";
});
vi.mock("../src/near.js", () => ({
  NEAR: 10n ** 24n,
  TGAS: 10n ** 12n,
  view: vi.fn(async (method: string) => {
    if (method === "get_market") return { collateral: "0x4200000000000000000000000000000000000006", debt: USDC, collateral_decimals: 18, debt_decimals: 6, gas_limit_cap: "600000", lt_bps: 8300 };
    throw new Error(`unexpected view ${method}`);
  }),
  viewAt: vi.fn(),
  viewReport: vi.fn(() => ""),
  call: vi.fn(async (_who: string, method: string) => {
    ev.order.push(method);
    return { hash: "near-tx", events: [] };
  }),
}));
vi.mock("../src/intents.js", async (orig) => {
  const real = await orig<typeof import("../src/intents.js")>();
  return {
    ...real,
    deliverViaIntents: vi.fn(async (_d: unknown, amount: bigint, _to: unknown, _who: unknown, _b: unknown, asset: string) => {
      ev.order.push(asset.includes("0x833589") ? `buy ${amount} USDC` : `buy gas`);
      if (ev.deliver === "SUCCESS" && asset.includes("0x833589")) ev.usdc += amount;
      return { status: ev.deliver, deliveryTxs: [], note: ev.deliver };
    }),
  };
});

const { Steward } = await import("../src/steward.js");
const { cfg } = await import("../src/config.js");
const pub = {
  readContract: vi.fn(async (q: { functionName: string }) => (q.functionName === "symbol" ? "USDC" : q.functionName === "balanceOf" ? ev.usdc : 0n)),
  getBalance: vi.fn(async () => 10n ** 18n), // gas in hand: only the USDC is bought
};
const x = { evm: "base", chainId: 8453, marketId: 1, realChain: true, realFunds: true, book: "base", aave: { pool: "0x0000000000000000000000000000000000000001", oracle: "0x0000000000000000000000000000000000000002" }, pub, chain: { id: 8453 }, transport: () => http("http://127.0.0.1:9") } as never;
const stalled = { id: 9, position_id: 3, state: "settling", settlement: { settler: "someone.near", repay_confirmed: false, repay_units: "56390000", started_at: "0" } };
const go = (s: InstanceType<typeof Steward>) => (s as unknown as { onSettling(r: unknown): Promise<void> }).onSettling(stalled);

beforeEach(() => {
  Object.assign(ev, { order: [], usdc: 56_280_000n, deliver: "SUCCESS" });
  process.env.STEWARD_ACCOUNT = "deep.near";
  process.env.STEWARD_EVM_KEY = generatePrivateKey();
  process.env.STEWARD_INTENTS_WAIT_S = "120";
});

describe("repay through NEAR Intents, in order", () => {
  it("runs on mainnet settings", () => expect(cfg.nearNetwork).toBe("mainnet"));
  it("buys the shortfall first, then takes over the stalled settlement", async () => {
    await go(new Steward("deep", x));
    expect(ev.order).toEqual(["buy 120000 USDC", "take_over_settlement"]);
  });
  it("a failed purchase leaves it uncommitted, and it doesn't try again within 10 minutes", async () => {
    ev.deliver = "REFUNDED";
    const s = new Steward("deep", x);
    await go(s);
    await go(s);
    expect(ev.order).toEqual(["buy 120000 USDC"]);
  });
  it("a steward with the repay in hand buys nothing", async () => {
    ev.usdc = 60_000_000n;
    await go(new Steward("deep", x));
    expect(ev.order).toEqual(["take_over_settlement"]);
  });
});
