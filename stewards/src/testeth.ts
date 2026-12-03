// "Get test ETH" on Base Sepolia and Arbitrum Sepolia: a visitor signs a message with their NEAR
// wallet (NEP-413) and the demo runner sends a small amount of test ETH to that account's home
// address on the chain (derived by NEAR's MPC contract; never an address the visitor types).
// Pure rules here (the message, the signature check, the limits); the runner does the reads and the send.
import { createHash } from "node:crypto";
import { PublicKey } from "near-api-js";
import { base58Decode } from "./mpccore.js";

export const TESTETH = {
  /** Per visitor's NEAR account per UTC day per chain. */
  amountWei: 25_000_000_000_000_000n, // 0.025 ETH: an $80 position at the test price, plus gas
  perDay: 40,
  /** Kept back for the demo runs; the sponsor refuses below it. */
  reserveFloorWei: 300_000_000_000_000_000n,
  /** A signed request is good for this long. */
  maxAgeMs: 10 * 60_000,
  recipient: TESTETH_RECIPIENT,
} as const;

/** Sepolia ETH is scarcer and only pays a steward's gas there (its collateral is minted test LINK):
 *  a smaller amount, fewer a day. */
export function testEthOf(chain: string): { amountWei: bigint; perDay: number } {
  return chain === "sepolia" ? { amountWei: 10_000_000_000_000_000n, perDay: 10 } : { amountWei: TESTETH.amountWei, perDay: TESTETH.perDay };
}

import { TESTETH_RECIPIENT, testEthMessage } from "./testethmsg.js";
export { testEthMessage };

/** NEP-413: sha256 of the borsh-encoded payload with its 2^31 + 413 tag. */
export function nep413Hash(message: string, nonce: Uint8Array, recipient: string, callbackUrl?: string | null): Buffer {
  const str = (s: string) => {
    const b = Buffer.from(s, "utf8");
    const len = Buffer.alloc(4);
    len.writeUInt32LE(b.length);
    return Buffer.concat([len, b]);
  };
  const tag = Buffer.alloc(4);
  tag.writeUInt32LE(2 ** 31 + 413);
  const cb = callbackUrl ? Buffer.concat([Buffer.from([1]), str(callbackUrl)]) : Buffer.from([0]);
  return createHash("sha256").update(Buffer.concat([tag, str(message), Buffer.from(nonce), str(recipient), cb])).digest();
}

export type TestEthRequest = { account: string; publicKey: string; signature: string; nonce: string; atMs: number };
export type TestEthState = { day: string; today: number; served: Record<string, { at: number; state: "sending" | "sent"; hash?: string; to?: string }>; nonces: Record<string, number> };
export const freshTestEth = (): TestEthState => ({ day: "", today: 0, served: {}, nonces: {} });

const ACCOUNT = /^(?=.{2,64}$)([a-z0-9]+[-_])*[a-z0-9]+(\.([a-z0-9]+[-_])*[a-z0-9]+)*$/;

/** Parse and check a request before any read: shape, age, nonce reuse, the signature itself. */
export function checkTestEthRequest(body: string, chain: string, st: TestEthState, now: number): { ok: true; req: TestEthRequest; key: string } | { ok: false; status: number; error: string } {
  let r: TestEthRequest;
  try {
    r = JSON.parse(body);
  } catch {
    return { ok: false, status: 400, error: "the request isn't JSON" };
  }
  if (typeof r?.account !== "string" || !ACCOUNT.test(r.account) || !r.account.endsWith(".testnet")) return { ok: false, status: 400, error: "a NEAR testnet account is needed" };
  if (typeof r.publicKey !== "string" || !r.publicKey.startsWith("ed25519:") || typeof r.signature !== "string" || typeof r.nonce !== "string" || typeof r.atMs !== "number") return { ok: false, status: 400, error: "the signed message is incomplete" };
  if (Math.abs(now - r.atMs) > TESTETH.maxAgeMs) return { ok: false, status: 400, error: "the signed message is too old: sign again" };
  const nonce = Buffer.from(r.nonce, "base64");
  if (nonce.length !== 32) return { ok: false, status: 400, error: "the nonce must be 32 bytes" };
  if (st.nonces[r.nonce] !== undefined) return { ok: false, status: 409, error: "this signed message was already used" };
  let good = false;
  try {
    // base64 (NEP-413), or "ed25519:" + base58 as some wallets return it
    const sig = r.signature.startsWith("ed25519:") ? Buffer.from(base58Decode(r.signature.slice(8))) : Buffer.from(r.signature, "base64");
    good = PublicKey.fromString(r.publicKey).verify(nep413Hash(testEthMessage(chain, r.account, r.atMs), nonce, TESTETH.recipient), sig);
  } catch {
    good = false;
  }
  if (!good) return { ok: false, status: 403, error: "the signature doesn't match the account's key" };
  return { ok: true, req: r, key: `${chain}:${r.account}:${new Date(now).toISOString().slice(0, 10)}` };
}

/** The limits, after the key is known to be the account's: once a day per account, a daily total,
 *  and the demo's reserve kept back. A key already served returns its first send. */
export function checkTestEthLimits(st: TestEthState, key: string, now: number, reserveWei: bigint, chain = ""): { ok: true } | { ok: false; status: number; error: string; already?: { hash?: string; to?: string } } {
  const t = testEthOf(chain);
  const prev = st.served[key];
  if (prev) return { ok: false, status: 429, error: prev.state === "sent" ? "already sent today to this account: try again tomorrow" : "a send for this account is in progress", already: { hash: prev.hash, to: prev.to } };
  const day = new Date(now).toISOString().slice(0, 10);
  if (st.day === day && st.today >= t.perDay) return { ok: false, status: 429, error: "today's test ETH is used up: try again tomorrow" };
  if (reserveWei < TESTETH.reserveFloorWei + t.amountWei) return { ok: false, status: 503, error: "the test ETH reserve is being refilled" };
  return { ok: true };
}

/** Record the send before it goes out (state "sending"), so a restart never sends it again. */
export function recordTestEth(st: TestEthState, key: string, nonce: string, now: number, to: string) {
  const day = new Date(now).toISOString().slice(0, 10);
  if (st.day !== day) {
    st.day = day;
    st.today = 0;
  }
  st.today += 1;
  st.served[key] = { at: now, state: "sending", to };
  st.nonces[nonce] = now;
  // keep two days of keys and nonces
  for (const [k, v] of Object.entries(st.served)) if (now - v.at > 2 * 86_400_000) delete st.served[k];
  for (const [k, t] of Object.entries(st.nonces)) if (now - t > 2 * 86_400_000) delete st.nonces[k];
}
