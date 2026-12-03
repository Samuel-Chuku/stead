// The swarm's rules: who may ask for a steward account and how often, that a signature names the
// exact account and key, that a crash never creates twice, and what a status report may claim.
import { describe, expect, it } from "vitest";
import { KeyPair } from "near-api-js";
import {
  acceptReport, checkCreateLimits, checkCreateRequest, checkReport, createMessage, freshDesk, freshReports, livenessOf, nameProblem, recordCreating, REPORT, reportMessage, settleCreating, signNep413, signReport, SWARM, swarmAccount, tagOf, verifyNep413, type Report,
} from "../src/swarm.js";

const NOW = 1_800_000_000_000;
const owner = KeyPair.fromRandom("ed25519");
const steward = KeyPair.fromRandom("ed25519");
const STEWARD_PK = steward.getPublicKey().toString();
const PARENT_OK = SWARM.parentFloorYocto + 10n * SWARM.fundYocto;

function request(over: Record<string, unknown> = {}, signFor?: { account: string; key: string }) {
  const name = (over.name as string) ?? "alice";
  const strategy = (over.strategy as string) ?? "patient";
  const publicKey = (over.publicKey as string) ?? STEWARD_PK;
  const atMs = (over.atMs as number) ?? NOW;
  const msg = createMessage(signFor?.account ?? swarmAccount(name, strategy), signFor?.key ?? publicKey, atMs);
  const s = signNep413(owner.toString(), msg);
  return JSON.stringify({ owner: "alice.testnet", ownerPublicKey: s.publicKey, name, strategy, publicKey, nonce: s.nonce, atMs, signature: s.signature, ...over });
}

describe("asking for a swarm account", () => {
  it("a good request names <name>-<strategy>.swarm.steadfi.testnet", () => {
    const v = checkCreateRequest(request(), freshDesk(), NOW);
    expect(v).toMatchObject({ ok: true, account: "alice-patient.swarm.steadfi.testnet" });
  });
  it("bad names, reserved names, the hedged strategy and non-ed25519 keys are refused before anything else", () => {
    expect(nameProblem("Al", "patient")).toMatch(/lowercase/);
    expect(nameProblem("a", "patient")).toMatch(/2–20/);
    expect(nameProblem("stead", "patient")).toMatch(/reserved/);
    expect(nameProblem("swift", "deep")).toMatch(/reserved/);
    expect(nameProblem("alice", "hedged")).toMatch(/strategy/);
    expect(checkCreateRequest(request({ name: "admin" }), freshDesk(), NOW)).toMatchObject({ ok: false, status: 400 });
    expect(checkCreateRequest(request({ publicKey: "secp256k1:abc" }), freshDesk(), NOW)).toMatchObject({ ok: false, status: 400 });
    expect(checkCreateRequest(request({ owner: "bob.near" }), freshDesk(), NOW)).toMatchObject({ ok: false, status: 400 });
    expect(checkCreateRequest(request({ owner: "x-deep.swarm.steadfi.testnet" }), freshDesk(), NOW)).toMatchObject({ ok: false, status: 400 });
    expect(checkCreateRequest("x".repeat(SWARM.maxBody + 1), freshDesk(), NOW)).toMatchObject({ ok: false, status: 413 });
  });
  it("a signature for one name or key can't create another", () => {
    const other = KeyPair.fromRandom("ed25519").getPublicKey().toString();
    // signed for alice-patient with the steward's key, sent as bob-patient / with another key
    expect(checkCreateRequest(request({ name: "bob" }, { account: swarmAccount("alice", "patient"), key: STEWARD_PK }), freshDesk(), NOW)).toMatchObject({ ok: false, status: 403 });
    expect(checkCreateRequest(request({ publicKey: other }, { account: swarmAccount("alice", "patient"), key: STEWARD_PK }), freshDesk(), NOW)).toMatchObject({ ok: false, status: 403 });
  });
  it("an old or reused signed request is refused", () => {
    expect(checkCreateRequest(request({ atMs: NOW - SWARM.maxAgeMs - 1 }), freshDesk(), NOW)).toMatchObject({ ok: false, status: 400 });
    const st = freshDesk();
    const body = request();
    const v = checkCreateRequest(body, st, NOW);
    if (!v.ok) throw new Error("expected ok");
    recordCreating(st, v.account, v.req, NOW);
    expect(checkCreateRequest(body, st, NOW + 1000)).toMatchObject({ ok: false, status: 409 });
  });
});

describe("the desk's limits", () => {
  const ok = (body: string, st = freshDesk()) => {
    const v = checkCreateRequest(body, st, NOW);
    if (!v.ok) throw new Error(v.error);
    return v;
  };
  it("the same request again returns the first answer; the same name with another key is taken", () => {
    const st = freshDesk();
    const v = ok(request(), st);
    recordCreating(st, v.account, v.req, NOW);
    const again = ok(request(), st);
    expect(checkCreateLimits(st, again.account, again.req, NOW, PARENT_OK)).toMatchObject({ ok: true, already: { state: "creating" } });
    const other = KeyPair.fromRandom("ed25519").getPublicKey().toString();
    const v2 = ok(request({ publicKey: other }), st);
    expect(checkCreateLimits(st, v2.account, v2.req, NOW, PARENT_OK)).toMatchObject({ ok: false, status: 409 });
  });
  it("one a day per owner, three ever, the daily total, and the parent's floor", () => {
    const st = freshDesk();
    const a = ok(request({ name: "one" }), st);
    expect(checkCreateLimits(st, a.account, a.req, NOW, PARENT_OK)).toEqual({ ok: true });
    recordCreating(st, a.account, a.req, NOW);
    const b = ok(request({ name: "two" }), st);
    expect(checkCreateLimits(st, b.account, b.req, NOW, PARENT_OK)).toMatchObject({ ok: false, status: 429 });
    const day = 86_400_000;
    recordCreating(st, b.account, b.req, NOW + day);
    const c = ok(request({ name: "three" }), st);
    recordCreating(st, c.account, c.req, NOW + 2 * day);
    const d = ok(request({ name: "four" }), st);
    expect(checkCreateLimits(st, d.account, d.req, NOW + 3 * day, PARENT_OK)).toMatchObject({ ok: false, error: expect.stringMatching(/at most/) });
    const busy = freshDesk();
    busy.day = new Date(NOW).toISOString().slice(0, 10);
    busy.today = SWARM.perDay;
    expect(checkCreateLimits(busy, a.account, a.req, NOW, PARENT_OK)).toMatchObject({ ok: false, status: 429 });
    expect(checkCreateLimits(freshDesk(), a.account, a.req, NOW, SWARM.parentFloorYocto)).toMatchObject({ ok: false, status: 503 });
  });
  it("a 'creating' left by a crash is settled from the chain, never sent twice", () => {
    const rec = { account: "x", owner: "o", publicKey: STEWARD_PK, at: NOW, state: "creating" as const };
    expect(settleCreating(rec, { exists: true, hasKey: true })).toBe("created");
    expect(settleCreating(rec, { exists: true, hasKey: false })).toBe("taken");
    expect(settleCreating(rec, { exists: false, hasKey: false })).toBe("send");
  });
});

describe("status reports", () => {
  const report = (over: Partial<Report> = {}): Report => ({ v: 1, account: "alice-patient.swarm.steadfi.testnet", contract: "multi.steadfi.testnet", atMs: NOW, version: "1.0.0", strategy: "patient", settings: { spreadBps: 250, bidDelayS: 10 }, markets: [0, 1], ai: "off", ...over });
  const signed = (over: Partial<Report> = {}) => JSON.stringify(signReport(steward.toString(), report(over)));
  it("a signed report checks, whatever the order of its settings", () => {
    const st = freshReports();
    const r = checkReport(signed(), st, NOW);
    expect(r.ok).toBe(true);
    const flipped = signReport(steward.toString(), report({ settings: { bidDelayS: 10, spreadBps: 250 } }));
    expect(checkReport(JSON.stringify(flipped), freshReports(), NOW).ok).toBe(true);
  });
  it("a changed field, an old report, a replay, more than one a minute and an oversize body are dropped", () => {
    const tampered = { ...JSON.parse(signed()), strategy: "swift" };
    expect(checkReport(JSON.stringify(tampered), freshReports(), NOW)).toMatchObject({ ok: false, status: 403 });
    expect(checkReport(signed({ atMs: NOW - REPORT.maxAgeMs - 1 }), freshReports(), NOW)).toMatchObject({ ok: false, status: 400 });
    const st = freshReports();
    const first = checkReport(signed(), st, NOW);
    if (!first.ok) throw new Error(first.error);
    acceptReport(st, first.report, NOW);
    expect(checkReport(signed(), st, NOW + 5_000)).toMatchObject({ ok: false, status: 409 });
    expect(checkReport(signed({ atMs: NOW + 1_000 }), st, NOW + 5_000)).toMatchObject({ ok: false, status: 429 });
    expect(checkReport(signed({ atMs: NOW + 61_000 }), st, NOW + 61_000).ok).toBe(true);
    expect(checkReport("x".repeat(REPORT.maxBody + 1), freshReports(), NOW)).toMatchObject({ ok: false, status: 413 });
  });
  it("a report carries no capital: unknown fields never reach the board", () => {
    const st = freshReports();
    const body = JSON.parse(signed());
    const r = checkReport(JSON.stringify({ ...body, capitalUsd: 1e9 }), st, NOW);
    if (!r.ok) throw new Error(r.error);
    acceptReport(st, r.report, NOW);
    expect(Object.keys(st.last["multi.steadfi.testnet:alice-patient.swarm.steadfi.testnet"].report).sort()).toEqual(["account", "ai", "atMs", "contract", "markets", "settings", "strategy", "v", "version"]);
  });
  const MOVE = { at: NOW - 60_000, from: "base-sepolia:ETH", to: "arbitrum-sepolia:ETH", out: "5100000000000000", state: "delivered" as const, dep: "0x" + "3b".repeat(32), del: ["CUjuLNL6gWf9FycnkCCwj2714X6e92eocXoVzEeVAxBx", "0x" + "a2".repeat(32)], ms: 33382 };
  it("a report without a wallet or moves signs exactly the text reports always signed", () => {
    expect(reportMessage(report())).toBe(`Stead steward report ${JSON.stringify({ v: 1, account: "alice-patient.swarm.steadfi.testnet", contract: "multi.steadfi.testnet", atMs: NOW, version: "1.0.0", strategy: "patient", settings: { bidDelayS: 10, spreadBps: 250 }, markets: [0, 1], ai: "off" })}`);
  });
  it("a wallet and moves are signed, kept, and tampering with a move is caught", () => {
    const st = freshReports();
    const r = checkReport(signed({ wallet: "0x" + "ab".repeat(20), moves: [MOVE] }), st, NOW);
    if (!r.ok) throw new Error(r.error);
    acceptReport(st, r.report, NOW);
    expect(st.last["multi.steadfi.testnet:alice-patient.swarm.steadfi.testnet"].report).toMatchObject({ wallet: "0x" + "ab".repeat(20), moves: [MOVE] });
    const body = JSON.parse(signed({ moves: [MOVE] }));
    body.moves[0].out = "9" + body.moves[0].out;
    expect(checkReport(JSON.stringify(body), freshReports(), NOW)).toMatchObject({ ok: false, status: 403 });
  });
  it("a malformed wallet or move, or more than three moves, is refused", () => {
    expect(checkReport(signed({ wallet: "0x123" }), freshReports(), NOW)).toMatchObject({ ok: false, status: 400 });
    expect(checkReport(signed({ moves: [{ ...MOVE, dep: "not a hash" }] }), freshReports(), NOW)).toMatchObject({ ok: false, status: 400 });
    expect(checkReport(signed({ moves: [{ ...MOVE, state: "quoted" as never }] }), freshReports(), NOW)).toMatchObject({ ok: false, status: 400 });
    expect(checkReport(signed({ moves: [MOVE, MOVE, MOVE, MOVE] }), freshReports(), NOW)).toMatchObject({ ok: false, status: 400 });
  });
  it("live within 10 minutes of the last report, then silent; never reported is its own state", () => {
    const st = freshReports();
    const r = checkReport(signed(), st, NOW);
    if (!r.ok) throw new Error(r.error);
    acceptReport(st, r.report, NOW);
    expect(livenessOf(st, "multi.steadfi.testnet", "alice-patient.swarm.steadfi.testnet", NOW + REPORT.silentAfterMs)).toBe("live");
    expect(livenessOf(st, "multi.steadfi.testnet", "alice-patient.swarm.steadfi.testnet", NOW + REPORT.silentAfterMs + 1)).toBe("silent");
    expect(livenessOf(st, "multi.steadfi.testnet", "bob.testnet", NOW)).toBe("no reports");
  });
  it("tags: ours STEAD, the swarm SWARM, anyone else OUTSIDE", () => {
    expect(tagOf("patient.steadfi.testnet")).toBe("STEAD");
    expect(tagOf("deep.usestead.near")).toBe("STEAD");
    expect(tagOf("alice-patient.swarm.steadfi.testnet")).toBe("SWARM");
    expect(tagOf("someone.testnet")).toBe("OUTSIDE");
  });
  it("NEP-413 round trip, and a wrong key fails", () => {
    const s = signNep413(steward.toString(), "hello");
    expect(verifyNep413("hello", s.nonce, s.publicKey, s.signature)).toBe(true);
    expect(verifyNep413("hello", s.nonce, owner.getPublicKey().toString(), s.signature)).toBe(false);
  });
});
