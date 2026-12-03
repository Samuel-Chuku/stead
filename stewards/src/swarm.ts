// The steward swarm: anyone's steward on testnet, under one parent account.
// - A person asks for an account `<name>-<strategy>.swarm.steadfi.testnet`, signing the request with
//   their own NEAR wallet (NEP-413). The swarm desk creates it with the steward's public key and a
//   little testnet NEAR; it never sees the steward's private key.
// - Every steward (ours too) sends a signed status report every few minutes; the feed keeps the
//   latest per steward for the site's Stewards board. Only what a signature can vouch for is taken
//   from a report (alive, version, strategy, settings, AI mode); capital, bids and wins come from the
//   chain.
// Pure rules here (messages, checks, limits); scripts/swarm-desk.ts and the feed do the reads and writes.
import { randomBytes } from "node:crypto";
import { KeyPair, PublicKey } from "near-api-js";
import { base58Decode } from "./mpccore.js";
import { nep413Hash } from "./testeth.js";
import { isHouse, stewardOf } from "./rescuelog.js";
import { createMessage, nameProblem, SWARM_PARENT_TESTNET, SWARM_STRATEGIES, swarmAccount, type Strategy } from "./swarmmsg.js";
export { createMessage, nameProblem, RESERVED, swarmAccount, swarmEnvFile, type Strategy } from "./swarmmsg.js";

export const SWARM_RECIPIENT = "usestead.xyz";
export const SWARM = {
  parent: { testnet: SWARM_PARENT_TESTNET } as Record<string, string>,
  strategies: SWARM_STRATEGIES,
  /** testnet NEAR each new account gets: registration 0.005, two open bid bonds 0.1 each, gas. */
  fundYocto: 300_000_000_000_000_000_000_000n,
  perOwnerPerDay: 1,
  perOwnerEver: 3,
  perDay: 20,
  /** The parent keeps at least this after funding an account; below it the desk refuses. */
  parentFloorYocto: 5_000_000_000_000_000_000_000_000n,
  maxAgeMs: 10 * 60_000,
  maxBody: 2048,
} as const;

const ACCOUNT = /^(?=.{2,64}$)([a-z0-9]+[-_])*[a-z0-9]+(\.([a-z0-9]+[-_])*[a-z0-9]+)*$/;


// ── NEP-413 signing and checking (shared with the stewards' reports) ──

/** True when `signature` is `publicKey`'s NEP-413 signature over the message. Never throws. */
export function verifyNep413(message: string, nonceB64: string, publicKey: string, signature: string, recipient = SWARM_RECIPIENT): boolean {
  try {
    const nonce = Buffer.from(nonceB64, "base64");
    if (nonce.length !== 32) return false;
    const sig = signature.startsWith("ed25519:") ? Buffer.from(base58Decode(signature.slice(8))) : Buffer.from(signature, "base64");
    return PublicKey.fromString(publicKey).verify(nep413Hash(message, nonce, recipient), sig);
  } catch {
    return false;
  }
}
/** Sign a message NEP-413-style with a key held by this process (a steward's own key). */
export function signNep413(secretKey: string, message: string, recipient = SWARM_RECIPIENT): { publicKey: string; signature: string; nonce: string } {
  const kp = KeyPair.fromString(secretKey as any);
  const nonce = randomBytes(32);
  const sig = kp.sign(nep413Hash(message, nonce, recipient));
  return { publicKey: kp.getPublicKey().toString(), signature: Buffer.from(sig.signature).toString("base64"), nonce: nonce.toString("base64") };
}
const ED_KEY = (k: unknown): k is string => {
  if (typeof k !== "string" || !k.startsWith("ed25519:")) return false;
  try {
    return base58Decode(k.slice(8)).length === 32;
  } catch {
    return false;
  }
};

// ── the desk: account requests ──

export type CreateRequest = { owner: string; ownerPublicKey: string; name: string; strategy: Strategy; publicKey: string; nonce: string; atMs: number; signature: string };
export type DeskRecord = { account: string; owner: string; publicKey: string; at: number; state: "creating" | "created"; tx?: string };
export type DeskState = { day: string; today: number; nonces: Record<string, number>; accounts: Record<string, DeskRecord> };
export const freshDesk = (): DeskState => ({ day: "", today: 0, nonces: {}, accounts: {} });
type Refusal = { ok: false; status: number; error: string };

/** Shape, name, strategy, key, age, nonce, signature: everything checked before any read or write. */
export function checkCreateRequest(body: string, st: DeskState, now: number, parent = SWARM.parent.testnet): { ok: true; req: CreateRequest; account: string } | Refusal {
  if (body.length > SWARM.maxBody) return { ok: false, status: 413, error: "the request is too large" };
  let r: CreateRequest;
  try {
    r = JSON.parse(body);
  } catch {
    return { ok: false, status: 400, error: "the request isn't JSON" };
  }
  if (typeof r?.owner !== "string" || !ACCOUNT.test(r.owner) || !r.owner.endsWith(".testnet")) return { ok: false, status: 400, error: "sign with a NEAR testnet account" };
  if (r.owner.endsWith("." + parent)) return { ok: false, status: 400, error: "a swarm account can't ask for another" };
  const bad = nameProblem(r.name, r.strategy);
  if (bad) return { ok: false, status: 400, error: bad };
  if (!ED_KEY(r.publicKey)) return { ok: false, status: 400, error: "the steward's public key must be an ed25519 key" };
  if (!ED_KEY(r.ownerPublicKey) || typeof r.signature !== "string" || typeof r.nonce !== "string" || typeof r.atMs !== "number") return { ok: false, status: 400, error: "the signed request is incomplete" };
  if (Math.abs(now - r.atMs) > SWARM.maxAgeMs) return { ok: false, status: 400, error: "the signed request is too old: sign again" };
  if (st.nonces[r.nonce] !== undefined) return { ok: false, status: 409, error: "this signed request was already used" };
  const account = swarmAccount(r.name, r.strategy, parent);
  if (!verifyNep413(createMessage(account, r.publicKey, r.atMs), r.nonce, r.ownerPublicKey, r.signature)) return { ok: false, status: 403, error: "the signature doesn't match the request" };
  return { ok: true, req: r, account };
}

/** The limits, after the signer is known to be the owner: an account already being made or made
 *  with this key returns the first answer; per owner per day and ever; a daily total; the parent's floor. */
export function checkCreateLimits(st: DeskState, account: string, req: CreateRequest, now: number, parentYocto: bigint): { ok: true } | { ok: true; already: DeskRecord } | Refusal {
  const prev = st.accounts[account];
  if (prev) return prev.publicKey === req.publicKey && prev.owner === req.owner ? { ok: true, already: prev } : { ok: false, status: 409, error: "that name is taken" };
  const mine = Object.values(st.accounts).filter((a) => a.owner === req.owner);
  const day = new Date(now).toISOString().slice(0, 10);
  if (mine.length >= SWARM.perOwnerEver) return { ok: false, status: 429, error: `an account can ask for ${SWARM.perOwnerEver} stewards at most` };
  if (mine.filter((a) => new Date(a.at).toISOString().slice(0, 10) === day).length >= SWARM.perOwnerPerDay) return { ok: false, status: 429, error: "one new steward a day per account: try again tomorrow" };
  if (st.day === day && st.today >= SWARM.perDay) return { ok: false, status: 429, error: "today's new stewards are used up: try again tomorrow" };
  if (parentYocto < SWARM.parentFloorYocto + SWARM.fundYocto) return { ok: false, status: 503, error: "the swarm desk is out of test NEAR: try again tomorrow" };
  return { ok: true };
}

/** Recorded before the transaction goes out, so a restart never creates or funds twice. */
export function recordCreating(st: DeskState, account: string, req: CreateRequest, now: number) {
  const day = new Date(now).toISOString().slice(0, 10);
  if (st.day !== day) {
    st.day = day;
    st.today = 0;
  }
  st.today += 1;
  st.nonces[req.nonce] = now;
  st.accounts[account] = { account, owner: req.owner, publicKey: req.publicKey, at: now, state: "creating" };
  for (const [k, t] of Object.entries(st.nonces)) if (now - t > 2 * 86_400_000) delete st.nonces[k];
}

/** A "creating" record left by a crash is settled from the chain: the account exists with the key →
 *  created; exists with another key → taken (the record is dropped); doesn't exist → send again. */
export function settleCreating(rec: DeskRecord, chain: { exists: boolean; hasKey: boolean }): "created" | "taken" | "send" {
  if (!chain.exists) return "send";
  return chain.hasKey ? "created" : "taken";
}

// ── status reports ──

/** A move the steward made between its own chains (testnet: through Tidepool), as it reports it: each
 *  transaction is named so anyone can check it on its chain. */
export type ReportMove = { at: number; from: string; to: string; out: string; state: "delivered" | "deposited" | "timeout" | "refunded" | "failed"; dep?: string; del?: string[]; ms?: number };
export type Report = {
  v: 1; account: string; contract: string; atMs: number; version: string; strategy: string; settings: Record<string, number>; markets: number[]; ai: "off" | "own" | "near-ai-signed";
  /** The EVM wallet it signs with, when that is its own key rather than its NEAR home (believed for Stead's own stewards only). */
  wallet?: string;
  /** Its latest moves between chains, newest first (at most 3). */
  moves?: ReportMove[];
};
export type SignedReport = Report & { nonce: string; publicKey: string; signature: string };
export const REPORT = { everyMs: 2 * 60_000, maxAgeMs: 5 * 60_000, minGapMs: 60_000, silentAfterMs: 10 * 60_000, maxTracked: 300, maxBody: 4096 } as const;

/** The signed text: the report's fields in a fixed order, so both sides build the same string. */
export function reportMessage(r: Report): string {
  // wallet and moves join the signed text only when present: reports from stewards that don't send
  // them sign exactly the text they always did
  const canon = { v: r.v, account: r.account, contract: r.contract, atMs: r.atMs, version: r.version, strategy: r.strategy, settings: Object.fromEntries(Object.entries(r.settings).sort(([a], [b]) => a.localeCompare(b))), markets: [...r.markets], ai: r.ai, ...(r.wallet !== undefined ? { wallet: r.wallet } : {}), ...(r.moves !== undefined ? { moves: r.moves.map(canonMove) } : {}) };
  return `Stead steward report ${JSON.stringify(canon)}`;
}

const canonMove = (m: ReportMove) => ({ at: m.at, from: m.from, to: m.to, out: m.out, state: m.state, ...(m.dep !== undefined ? { dep: m.dep } : {}), ...(m.del !== undefined ? { del: [...m.del] } : {}), ...(m.ms !== undefined ? { ms: m.ms } : {}) });
const MOVE_STATES = ["delivered", "deposited", "timeout", "refunded", "failed"];
const HASH = (h: unknown) => typeof h === "string" && /^(0x[0-9a-fA-F]{64}|[1-9A-HJ-NP-Za-km-z]{43,44})$/.test(h);
const CHAIN_ASSET = (k: unknown) => typeof k === "string" && /^[a-z-]{2,20}:[A-Za-z]{2,6}$/.test(k);
/** A reported move is well formed: known state, asset keys, a digits-only amount, real-looking hashes. */
export function validMove(m: any): m is ReportMove {
  return !!m && typeof m === "object" && Number.isFinite(m.at) && CHAIN_ASSET(m.from) && CHAIN_ASSET(m.to) && typeof m.out === "string" && /^\d{1,30}$/.test(m.out) && MOVE_STATES.includes(m.state) && (m.dep === undefined || HASH(m.dep)) && (m.del === undefined || (Array.isArray(m.del) && m.del.length <= 3 && m.del.every(HASH))) && (m.ms === undefined || (Number.isInteger(m.ms) && m.ms >= 0));
}

export function signReport(secretKey: string, r: Report): SignedReport {
  return { ...r, ...signNep413(secretKey, reportMessage(r)) };
}

export type ReportState = { last: Record<string, { atMs: number; receivedAt: number; report: Report }>; dropped: number };
export const freshReports = (): ReportState => ({ last: {}, dropped: 0 });

/** Checks that need no network: size, shape, age, order, rate, signature. The caller then checks on
 *  chain that the key belongs to the account and that it is a registered, non-removed steward. */
export function checkReport(body: string, st: ReportState, now: number): { ok: true; report: SignedReport } | Refusal {
  if (body.length > REPORT.maxBody) return { ok: false, status: 413, error: "the report is too large" };
  let r: SignedReport;
  try {
    r = JSON.parse(body);
  } catch {
    return { ok: false, status: 400, error: "the report isn't JSON" };
  }
  if (r?.v !== 1 || typeof r.account !== "string" || !ACCOUNT.test(r.account) || typeof r.contract !== "string" || !ACCOUNT.test(r.contract)) return { ok: false, status: 400, error: "the report's account or contract is missing" };
  if (typeof r.atMs !== "number" || typeof r.version !== "string" || r.version.length > 40 || typeof r.strategy !== "string" || r.strategy.length > 20) return { ok: false, status: 400, error: "the report is incomplete" };
  if (!r.settings || typeof r.settings !== "object" || Object.keys(r.settings).length > 12 || Object.values(r.settings).some((v) => typeof v !== "number" || !Number.isFinite(v))) return { ok: false, status: 400, error: "settings are numbers only" };
  if (!Array.isArray(r.markets) || r.markets.length > 16 || r.markets.some((m) => !Number.isInteger(m) || m < 0)) return { ok: false, status: 400, error: "markets are market ids" };
  if (!["off", "own", "near-ai-signed"].includes(r.ai)) return { ok: false, status: 400, error: "ai is off, own or near-ai-signed" };
  if (r.wallet !== undefined && !(typeof r.wallet === "string" && /^0x[0-9a-fA-F]{40}$/.test(r.wallet))) return { ok: false, status: 400, error: "wallet is an EVM address" };
  if (r.moves !== undefined && !(Array.isArray(r.moves) && r.moves.length <= 3 && r.moves.every(validMove))) return { ok: false, status: 400, error: "moves are at most 3, each with its chains, amount, state and hashes" };
  if (!ED_KEY(r.publicKey) || typeof r.signature !== "string" || typeof r.nonce !== "string") return { ok: false, status: 400, error: "the report isn't signed" };
  if (Math.abs(now - r.atMs) > REPORT.maxAgeMs) return { ok: false, status: 400, error: "the report is too old" };
  const prev = st.last[`${r.contract}:${r.account}`];
  if (prev && r.atMs <= prev.atMs) return { ok: false, status: 409, error: "a newer report from this steward is already in" };
  if (prev && now - prev.receivedAt < REPORT.minGapMs) return { ok: false, status: 429, error: "one report a minute" };
  if (!verifyNep413(reportMessage(r), r.nonce, r.publicKey, r.signature)) return { ok: false, status: 403, error: "the signature doesn't match the report" };
  return { ok: true, report: r };
}

/** Keep the report (after the chain checks passed); the oldest silent stewards go first past the cap. */
export function acceptReport(st: ReportState, r: SignedReport, now: number) {
  // only the known fields: anything else a report carries (a claimed balance, say) is dropped
  const report: Report = { v: 1, account: r.account, contract: r.contract, atMs: r.atMs, version: r.version, strategy: r.strategy, settings: r.settings, markets: r.markets, ai: r.ai, ...(r.wallet ? { wallet: r.wallet } : {}), ...(r.moves ? { moves: r.moves.map(canonMove) } : {}) };
  st.last[`${r.contract}:${r.account}`] = { atMs: r.atMs, receivedAt: now, report };
  const keys = Object.keys(st.last);
  if (keys.length > REPORT.maxTracked) {
    keys.sort((a, b) => st.last[a].receivedAt - st.last[b].receivedAt);
    for (const k of keys.slice(0, keys.length - REPORT.maxTracked)) delete st.last[k];
  }
}

export type Liveness = "live" | "silent" | "no reports";
export const livenessOf = (st: ReportState, contract: string, account: string, now: number): Liveness => {
  const r = st.last[`${contract}:${account}`];
  return !r ? "no reports" : now - r.receivedAt <= REPORT.silentAfterMs ? "live" : "silent";
};
/** STEAD for ours, SWARM for the swarm parent's accounts, OUTSIDE for anyone else's. */
export function tagOf(account: string): "STEAD" | "SWARM" | "OUTSIDE" {
  if (Object.values(SWARM.parent).some((p) => account.endsWith("." + p))) return "SWARM";
  return isHouse(stewardOf(account)) ? "STEAD" : "OUTSIDE";
}
