// The replay picker's rules: which rescue the replay opens on, what each preset and chain filter
// lists and in what order, and which rescue is offered next. Plus the one-line summary they read.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { biggestRescue, chainCounts, nextRescue, PICKER_START, pickerRows, toggleChain, toggleNet } from "../../web/src/board/controls.js";
import { summarizeRecording } from "../src/recsummary.js";

type R = { id: string; net: "mainnet" | "testnet"; chain: string; outcome: string; topupUsd: number | null; openedAtMs: number; stewards: string[] };
const r = (id: string, chain: string, topupUsd: number | null, outcome = "bought back", openedAtMs = 0, stewards = ["deep"]): R => ({ id, net: /sepolia/.test(chain) ? "testnet" : "mainnet", chain, outcome, topupUsd, openedAtMs, stewards });
const LIST = [
  r("m78", "ethereum", 23.57, "settled", 1),
  r("m84", "base", 31.3, "bought back", 2, ["patient", "swift"]),
  r("m89", "base", 32.51, "bought back", 3, ["deep", "patient", "swift"]),
  r("m90", "arbitrum", 26.86, "bought back", 4, ["deep", "patient", "swift"]),
  r("m88", "base", null, "uncovered", 5, []),
  r("t8", "sepolia", 519.13, "bought back", 0),
  r("t14", "arbitrum-sepolia", 40, "settled", 6),
];

describe("the replay's default", () => {
  it("opens on the largest completed real-funds rescue, never a testnet one however large", () => {
    expect(biggestRescue(LIST, "x")).toBe("m89");
  });
  it("takes the newest of two equal sizes", () => {
    expect(biggestRescue([r("a", "base", 10, "bought back", 1), r("b", "arbitrum", 10, "bought back", 2)], "x")).toBe("b");
  });
  it("skips failed and uncovered rescues, and falls back when nothing has a size", () => {
    expect(biggestRescue([r("f", "base", 99, "failed")], "fallback")).toBe("fallback");
    expect(biggestRescue([r("n", "base", null)], "fallback")).toBe("fallback");
  });
});

describe("the picker's rows", () => {
  it("BIGGEST lists real funds first, largest first, and hides rescues that didn't complete", () => {
    expect(pickerRows(LIST, PICKER_START).map((x) => x.id)).toEqual(["m89", "m84", "m90", "m78", "t8", "t14"]);
  });
  it("shows the incomplete ones when asked", () => {
    expect(pickerRows(LIST, { ...PICKER_START, incomplete: true }).map((x) => x.id)).toContain("m88");
  });
  it("LATEST orders by date, POOLED keeps two or more winners, SETTLED keeps settled ones", () => {
    expect(pickerRows(LIST, { ...PICKER_START, preset: "latest" }).map((x) => x.id)[0]).toBe("t14");
    expect(pickerRows(LIST, { ...PICKER_START, preset: "pooled" }).map((x) => x.id)).toEqual(["m89", "m84", "m90"]);
    expect(pickerRows(LIST, { ...PICKER_START, preset: "settled" }).map((x) => x.id)).toEqual(["m78", "t14"]);
  });
  it("ON ARBITRUM keeps Arbitrum and Arbitrum Sepolia; a chain button keeps just that chain", () => {
    expect(pickerRows(LIST, { ...PICKER_START, preset: "arbitrum" }).map((x) => x.id)).toEqual(["m90", "t14"]);
    expect(pickerRows(LIST, { ...PICKER_START, nets: ["mainnet"], chains: ["base"] }).map((x) => x.id)).toEqual(["m89", "m84"]);
  });
  it("a network keeps its rescues; its chains narrow further, several at once", () => {
    const main = toggleNet(PICKER_START, "mainnet");
    expect(pickerRows(LIST, main).map((x) => x.id)).toEqual(["m89", "m84", "m90", "m78"]);
    expect(pickerRows(LIST, toggleNet(PICKER_START, "testnet")).map((x) => x.id)).toEqual(["t8", "t14"]);
    const two = toggleChain(toggleChain(main, "base"), "arbitrum");
    expect(pickerRows(LIST, two).map((x) => x.id)).toEqual(["m89", "m84", "m90"]);
    expect(pickerRows(LIST, toggleChain(two, "base")).map((x) => x.id)).toEqual(["m90"]);
  });
  it("picking the second network clears both and shows everything; unpicking a network drops its chains", () => {
    const both = toggleNet(toggleNet(PICKER_START, "mainnet"), "testnet");
    expect([both.nets, both.chains]).toEqual([[], []]);
    expect(pickerRows(LIST, both)).toEqual(pickerRows(LIST, PICKER_START));
    const off = toggleNet(toggleChain(toggleNet(PICKER_START, "mainnet"), "base"), "mainnet");
    expect([off.nets, off.chains]).toEqual([[], []]);
  });
  it("counts each chain under the other filters", () => {
    const c = chainCounts(LIST, PICKER_START);
    expect([c.get("base"), c.get("arbitrum"), c.get("ethereum"), c.get("sepolia")]).toEqual([2, 1, 1, 1]);
    expect([c.get("mainnet"), c.get("testnet")]).toEqual([4, 2]);
  });
});

describe("the next rescue", () => {
  it("is the next in the default order, wrapping at the end", () => {
    expect(nextRescue(LIST, "m89")?.id).toBe("m84");
    expect(nextRescue(LIST, "t14")?.id).toBe("m89");
  });
  it("is none when there is only one", () => {
    expect(nextRescue([LIST[0]], "m78")).toBeNull();
  });
});

describe("a recording's one-line summary", () => {
  it("values the top-up at the opening price and lists the winners with their premiums (rescue 89)", () => {
    const log = JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "web", "public", "replays", "mainnet-rescue-89.json"), "utf8"));
    const s = summarizeRecording(log);
    expect(s.chain).toBe("base");
    expect(s.stewards).toEqual(["deep", "patient", "swift"]);
    expect(s.bps).toEqual([150, 280]);
    expect(s.topupUsd).toBeCloseTo((0.0065 + 0.0075 + 0.005752929717580841) * 1645.60987432, 1);
  });
  it("falls back to the close's winners when no top-up transfer was recorded", () => {
    const s = summarizeRecording({ outcome: "bought back", openedAtMs: 1, evmChain: "arbitrum", atOpen: { collateral: "1", collateralUsd: 1, debtUsd: 1, priceUsd: 2000 }, events: [{ t: 0, kind: "AUCTION_CLOSE", winners: [{ steward: "deep", bps: 150, amount: "0.01" }], evidence: {} as never }] } as never);
    expect(s.stewards).toEqual(["deep"]);
    expect(s.topupUsd).toBe(20);
  });
});
