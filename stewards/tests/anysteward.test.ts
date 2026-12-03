// Registering a steward is open to anyone: a rescue won by someone else's steward must record,
// replay and list like one won by Stead's own. Offline (the recorded rescue 8, its winner renamed).
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { buildLog, isHouse, stewardOf, type Inputs, type RescueEvent } from "../src/rescuelog.js";
import { buildRecords, type RawContract } from "../src/records.js";
import { boardAt, codeOf, colourOf, nameOf, rosterOf, tileHtml } from "../../web/src/board/model.js";

const SWARM = "alice-patient.swarm.steadfi.testnet";
const text = readFileSync(new URL("./fixtures/rescue-8-chain.json", import.meta.url), "utf8");
// rescue 8 was won by hedged: the same chain record with the winner's account replaced
const raw: Inputs = JSON.parse(text.replaceAll("hedged.steadfi.testnet", SWARM));
const log = buildLog(raw);
const of = <K extends RescueEvent["kind"]>(k: K) => log.events.filter((e) => e.kind === k) as Extract<RescueEvent, { kind: K }>[];

describe("which steward an account is", () => {
  it("Stead's own by short name on their own parents only; anyone else by full account", () => {
    expect(stewardOf("patient.steadfi.testnet")).toBe("patient");
    expect(stewardOf("deep.usestead.near")).toBe("deep");
    expect(stewardOf("patient.v2.steadfi.testnet")).toBe("patient");
    expect(stewardOf("patient.swarm.steadfi.testnet")).toBe("patient.swarm.steadfi.testnet");
    expect(stewardOf(SWARM)).toBe(SWARM);
    expect(stewardOf("patient.alice.testnet")).toBe("patient.alice.testnet");
    expect(stewardOf("someone.testnet")).toBe("someone.testnet");
    expect(stewardOf("")).toBeNull();
    expect(isHouse("patient")).toBe(true);
    expect(isHouse(SWARM)).toBe(false);
  });
});

describe("a rescue won by someone else's steward", () => {
  it("keeps its bid, its win, its top-up and its claim", () => {
    expect(of("BID").map((b) => b.steward)).toEqual(["swift", SWARM, "deep", "patient"]);
    expect(of("AUCTION_CLOSE")[0].winners).toEqual([{ steward: SWARM, bps: 100, amount: "0.00865215" }]);
    expect(of("TOPUP_SENT")[0]).toMatchObject({ steward: SWARM, amount: "0.00865215" });
    expect(of("CLAIM_MINTED")[0]).toMatchObject({ holder: SWARM, claim: "3-5-0" });
  });

  it("replays on the board: its row ranks, it wins, its tile is neutral", () => {
    expect(rosterOf(log)).toEqual(["patient", "hedged", "pool", "deep", "swift", SWARM]);
    const end = boardAt(log, 1e6);
    const row = end.rows.find((r) => r.steward === SWARM)!;
    expect(row).toMatchObject({ bps: 100, badge: "WON" });
    expect(end.title).toContain("alice-patient won");
    expect(end.claim?.holder).toBe(SWARM);
    expect(codeOf(SWARM)).toBe("AL");
    expect(colourOf(SWARM)).toBe("var(--st-quiet)");
    expect(nameOf(SWARM)).toBe("alice-patient");
    expect(tileHtml(SWARM, 22)).toContain("st-tile--swarm");
    expect(tileHtml("patient", 22)).not.toContain("st-tile--swarm");
    expect(colourOf("patient")).toBe("var(--st-steward-patient)");
  });
});

describe("the stewards list", () => {
  it("keeps same-named stewards on two networks apart, and lists anyone else's", () => {
    const empty = { markets: [], positions: [], rescues: [], claims: [] } as unknown as Omit<RawContract, "contract" | "stewards">;
    const r = buildRecords([
      { ...empty, contract: "multi.steadfi.testnet", stewards: ["patient.steadfi.testnet", SWARM] },
      { ...empty, contract: "app.usestead.near", stewards: ["patient.usestead.near"] },
    ]);
    expect(r.stewards.map((s) => s.account).sort()).toEqual([SWARM, "patient.steadfi.testnet", "patient.usestead.near"].sort());
    expect(r.stewards.find((s) => s.account === SWARM)!.name).toBe(SWARM);
    expect(r.stewards.find((s) => s.account === "patient.usestead.near")!.name).toBe("patient");
  });
});
