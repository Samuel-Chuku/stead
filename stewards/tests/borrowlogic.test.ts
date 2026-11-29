import { describe, it, expect } from "vitest";
import { privateKeyToAccount, generatePrivateKey, sign } from "viem/accounts";
import { parseTransaction } from "viem";
import { fundingNeed, borrowForHf, buybackSend, quoteRequest, stepOf, advance, canSend, inFlight, loadFundings, checkAddress, homeTx, payloadOf, signedHomeTx, sendAllNative, SOURCE_ASSETS, DESTINATION_ASSET, MIN_BORROW_HF, minBorrowHf, maxBorrow, type FundingRecord } from "../../web/src/borrow/logic";
import { readFileSync } from "node:fs";

const near = SOURCE_ASSETS.find((s) => s.chain === "near" && s.symbol === "USDC")!;
const POS = "0x102ebA7E82D827C7A1011aF1aBC551374D60c1B8";
const rec = (o: Partial<FundingRecord> = {}): FundingRecord => ({ id: "dep1", net: "mainnet", positionId: 4, destChain: "base", destination: POS, expectOut: "1000", balanceBefore: "500", source: near, depositAddress: "dep1", amountIn: "7", deadline: new Date(10_000).toISOString(), sentTx: null, step: "deposit", createdAt: 0, ...o });

describe("what a funding asks for", () => {
  it("is the collateral plus a shown gas reserve, per chain", () => {
    expect(fundingNeed(60_600_000_000_000_000n, "base")).toEqual({ collateral: 60_600_000_000_000_000n, gas: 2_000_000_000_000_000n, total: 62_600_000_000_000_000n });
    expect(fundingNeed(1n, "ethereum").gas).toBe(3_000_000_000_000_000n);
    expect(() => fundingNeed(0n, "base")).toThrow();
  });
});

describe("borrowing to a health", () => {
  it("lands just above the target, and never aims under 1.20", () => {
    // $100 collateral (base units 1e8), LT 84 %, no debt, USDC at $1 (1e8), 6 decimals → for HF 1.4: $60 debt
    const u = borrowForHf(10_000_000_000n, 0n, 8400, 1.4, 100_000_000n, 6);
    expect(u).toBe(59_940_000n); // 0.1 % under $60
    expect(() => borrowForHf(10_000_000_000n, 0n, 8400, 1.19, 100_000_000n, 6)).toThrow();
    expect(() => borrowForHf(10_000_000_000n, 7_000_000_000n, 8400, 1.4, 100_000_000n, 6)).toThrow(/already/);
    expect(MIN_BORROW_HF).toBeGreaterThan(1.15);
  });
});

describe("buy-back", () => {
  it("sends exactly what open claims are owed, less what the position holds", () => {
    const c = [{ owed_units: "12318000000000000", status: "open" }, { owed_units: "7245598319495662", status: "open" }, { owed_units: "5", status: "bought_back" }];
    expect(buybackSend(c, 0n)).toEqual({ owed: 19_563_598_319_495_662n, send: 19_563_598_319_495_662n });
    expect(buybackSend(c, 19_563_598_319_495_662n).send).toBe(0n);
  });
});

describe("the 1Click quote", () => {
  it("asks for an exact output to the position, refunds to the user's own account", () => {
    const q = quoteRequest({ source: near, destinationAssetId: DESTINATION_ASSET.base!.gateway, amountOut: 62_600_000_000_000_000n, recipient: POS, refundTo: "borrower.usestead.near", now: 0, dry: true });
    expect(q).toMatchObject({ swapType: "EXACT_OUTPUT", depositType: "ORIGIN_CHAIN", recipient: POS, recipientType: "DESTINATION_CHAIN", refundTo: "borrower.usestead.near", refundType: "ORIGIN_CHAIN", amount: "62600000000000000", destinationAsset: "nep141:base.omft.near" });
    expect(() => quoteRequest({ source: near, destinationAssetId: "x", amountOut: 0n, recipient: POS, refundTo: "a", now: 0, dry: true })).toThrow();
    expect(() => quoteRequest({ source: near, destinationAssetId: "x", amountOut: 1n, recipient: "borrower.near", refundTo: "a", now: 0, dry: true })).toThrow();
  });
  it("every source asset exists in the 1Click token list", () => {
    const ids = new Set((JSON.parse(readFileSync(new URL("./fixtures/1click-tokens.json", import.meta.url), "utf8")).tokens as { assetId: string }[]).map((t) => t.assetId));
    for (const s of SOURCE_ASSETS) expect(ids.has(s.assetId), `${s.chain} ${s.symbol}`).toBe(true);
    for (const d of Object.values(DESTINATION_ASSET)) for (const a of [d!.gateway, d!.weth]) expect(ids.has(a), a).toBe(true);
  });
});

describe("the funding record", () => {
  it("maps every 1Click status to one step", () => {
    expect(["PENDING_DEPOSIT", "KNOWN_DEPOSIT_TX", "PROCESSING", "SUCCESS", "REFUNDED", "FAILED", "INCOMPLETE_DEPOSIT"].map(stepOf)).toEqual(["deposit", "waiting", "processing", "delivered", "refunded", "failed", "incomplete"]);
  });
  it("says arrived only when the destination balance grew by the expected amount", () => {
    expect(advance(rec({ sentTx: "t" }), { status: "SUCCESS", now: 0 }).step).toBe("delivered");
    expect(advance(rec({ sentTx: "t" }), { status: "SUCCESS", balanceNow: 1400n, now: 0 }).step).toBe("delivered"); // grew 900 < 1000
    expect(advance(rec({ sentTx: "t" }), { status: "SUCCESS", balanceNow: 1500n, now: 0 }).step).toBe("arrived");
    expect(advance(rec({ step: "arrived" }), { status: "FAILED", now: 0 }).step).toBe("arrived"); // final stays final
  });
  it("expires an unpaid quote, and never sends twice to one deposit address", () => {
    expect(advance(rec(), { status: "PENDING_DEPOSIT", now: 20_000 }).step).toBe("expired");
    expect(canSend(rec(), 5_000).ok).toBe(true);
    expect(canSend(rec({ sentTx: "x" }), 5_000).ok).toBe(false);
    expect(canSend(rec(), 20_000).ok).toBe(false);
  });
  it("keeps one funding in flight per position, and survives a bad store", () => {
    const all = [rec(), rec({ id: "d2", positionId: 5 }), rec({ id: "d3", step: "arrived" })];
    expect(inFlight(all, "mainnet", 4)?.id).toBe("dep1");
    expect(inFlight(all, "testnet", 4)).toBeUndefined();
    expect(loadFundings("{bad")).toEqual([]);
    expect(loadFundings(JSON.stringify(all)).length).toBe(3);
  });
});

describe("withdrawal addresses", () => {
  it("accepts lower case and a correct checksum, refuses a wrong checksum and the zero address", () => {
    expect(checkAddress("0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed")).toEqual({ ok: true, address: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed" });
    expect(checkAddress("0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed").ok).toBe(true);
    expect(checkAddress("0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAeD").ok).toBe(false);
    expect(checkAddress("0x" + "0".repeat(40)).ok).toBe(false);
    expect(checkAddress("borrower.near").ok).toBe(false);
  });
});

describe("home address transactions", () => {
  const key = generatePrivateKey();
  const home = privateKeyToAccount(key).address;
  const mpc = async (payload: `0x${string}`) => {
    const s = await sign({ hash: payload, privateKey: key });
    return { big_r: { affine_point: (s.yParity ? "03" : "02") + s.r.slice(2).padStart(64, "0") }, s: { scalar: s.s.slice(2).padStart(64, "0") }, recovery_id: s.yParity! };
  };
  const fees = { chainId: 8453, nonce: 3, gas: 60_000n, maxFeePerGas: 100_000_000n, maxPriorityFeePerGas: 1_000_000n };
  it("builds and signs a token transfer that recovers to the home address", async () => {
    const tx = homeTx({ kind: "erc20", token: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", to: POS, amount: 5n }, fees);
    const signed = await signedHomeTx(tx, await mpc(payloadOf(tx)), home);
    const p = parseTransaction(signed);
    expect(p.to?.toLowerCase()).toBe("0x833589fcd6edb6e08f4c7c32d4f71b54bda02913");
    expect(p.chainId).toBe(8453);
  });
  it("refuses a signature that belongs to another address", async () => {
    const tx = homeTx({ kind: "native", to: POS, value: 1n }, fees);
    await expect(signedHomeTx(tx, await mpc(payloadOf(tx)), privateKeyToAccount(generatePrivateKey()).address)).rejects.toThrow(/not sent/);
  });
  it("sending all of the native coin leaves its own gas (and the L1 fee margin on Base)", () => {
    expect(sendAllNative(10n ** 18n, 21_000n, 100_000_000n, "base")).toBe(10n ** 18n - 21_000n * 100_000_000n - 2_000_000_000_000n);
    expect(sendAllNative(1n, 21_000n, 100_000_000n, "ethereum")).toBe(0n);
  });
});

describe("borrowing by amount", () => {
  it("shows the health a borrow leads to, and caps it at 1.20", async () => {
    const { hfAfterBorrow, maxBorrow } = await import("../../web/src/borrow/logic");
    // $100 collateral, LT 84 %, no debt: borrowing $56 → HF 1.5
    expect(hfAfterBorrow(10_000_000_000n, 0n, 8400, 56_000_000n, 100_000_000n, 6)).toBeCloseTo(1.5, 6);
    expect(hfAfterBorrow(10_000_000_000n, 0n, 8400, 0n, 100_000_000n, 6)).toBeNull();
    const max = maxBorrow(10_000_000_000n, 0n, 8400, 100_000_000n, 6);
    expect(hfAfterBorrow(10_000_000_000n, 0n, 8400, max, 100_000_000n, 6)!).toBeGreaterThanOrEqual(1.2);
    expect(maxBorrow(10_000_000_000n, 7_000_000_000n, 8400, 100_000_000n, 6)).toBe(0n); // already under 1.20
  });
});

describe("withdrawing collateral", () => {
  it("shows the health after, keeps it at 1.20 or more, and allows everything without debt", async () => {
    const { hfAfterWithdraw, maxWithdraw } = await import("../../web/src/borrow/logic");
    const price = 165_000_000_000n; // $1,650 per WETH (1e8 base)
    const held = 60_000_000_000_000_000n; // 0.06 WETH = $99
    // $99 collateral, $55 debt, LT 84 %: HF 1.512
    expect(hfAfterWithdraw(9_900_000_000n, 5_500_000_000n, 8400, 0n, price, 18)!).toBeCloseTo(1.512, 3);
    const max = maxWithdraw(9_900_000_000n, 5_500_000_000n, 8400, held, price, 18);
    expect(max).toBeGreaterThan(0n);
    expect(hfAfterWithdraw(9_900_000_000n, 5_500_000_000n, 8400, max, price, 18)!).toBeGreaterThanOrEqual(1.2);
    expect(hfAfterWithdraw(9_900_000_000n, 5_500_000_000n, 8400, max + 2_000_000_000_000_000n, price, 18)!).toBeLessThan(1.2);
    expect(maxWithdraw(9_900_000_000n, 0n, 8400, held, price, 18)).toBe(held);
    expect(maxWithdraw(9_900_000_000n, 7_000_000_000n, 8400, held, price, 18)).toBe(0n); // already under 1.20
  });
});

describe("repaying", () => {
  it("asks only a hair over the debt, and never more than the home address holds", async () => {
    const { debtUnitsWithMargin, repayPlan, hfAfterRepay } = await import("../../web/src/borrow/logic");
    const want = debtUnitsWithMargin(5_586_000_000n, 100_000_000n, 6); // $55.86 → 55.86 USDC + 0.01 %
    expect(want).toBe(55_865_586n);
    // the home address holds 55.869453: enough (this is the case that reverted with a 0.2 % margin)
    expect(repayPlan(want, 0n, 55_869_453n)).toEqual({ send: 55_865_586n, ok: true, missing: 0n });
    expect(repayPlan(want, 1_000_000n, 55_869_453n).send).toBe(54_865_586n);
    expect(repayPlan(want, 0n, 50_000_000n)).toEqual({ send: 50_000_000n, ok: false, missing: 5_865_586n });
    expect(hfAfterRepay(9_900_000_000n, 5_586_000_000n, 8400, 55_860_000n, 100_000_000n, 6)).toBeNull();
    expect(hfAfterRepay(9_900_000_000n, 5_586_000_000n, 8400, 20_000_000n, 100_000_000n, 6)!).toBeGreaterThan(1.488);
  });
});

describe("the exact debt", () => {
  it("repays from the debt token's units, not a dollar figure (USDC is priced near $1, not at it)", async () => {
    const { debtWithMargin } = await import("../../web/src/borrow/logic");
    // the case that reverted: debt 55.869479 USDC; the dollar route asked 55.865586
    expect(debtWithMargin(55_869_479n)).toBe(55_875_065n);
    expect(debtWithMargin(55_869_479n)).toBeGreaterThan(55_869_479n);
    expect(debtWithMargin(5n)).toBe(6n);
    expect(debtWithMargin(0n)).toBe(0n);
  });
});

describe("how far the borrow form may go", () => {
  // $100 collateral, 84 % threshold, no debt yet; USDC at $1
  const coll = 100_00000000n;
  it("goes past the 1.15 trigger (a borrower may choose a rescue) but never to early settlement at 1.10", () => {
    for (const net of ["mainnet", "testnet"] as const) {
      expect(minBorrowHf(net)).toBeLessThan(1.15);
      expect(minBorrowHf(net)).toBeGreaterThan(1.1);
      expect(() => borrowForHf(coll, 0n, 8400, 1.14, 100_000_000n, 6, minBorrowHf(net))).not.toThrow();
      expect(() => borrowForHf(coll, 0n, 8400, 1.1, 100_000_000n, 6, minBorrowHf(net))).toThrow();
    }
    // the default (no floor given) stays at the safe 1.2
    expect(MIN_BORROW_HF).toBeGreaterThanOrEqual(1.2);
    expect(() => borrowForHf(coll, 0n, 8400, 1.14, 100_000_000n, 6)).toThrow();
    const max = maxBorrow(coll, 0n, 8400, 100_000_000n, 6, minBorrowHf("mainnet"));
    expect(Number(max) / 1e6).toBeLessThanOrEqual(84 / 1.12);
    expect(Number(max) / 1e6).toBeGreaterThan(84 / 1.12 - 0.2);
  });
});
