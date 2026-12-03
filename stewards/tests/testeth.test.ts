// "Get test ETH": only a request signed by the account's own key passes, once per account per day,
// within the day's total, with the demo's reserve kept back; a send is recorded before it goes out.
import { describe, expect, it } from "vitest";
import { KeyPair } from "near-api-js";
import { checkTestEthLimits, checkTestEthRequest, freshTestEth, nep413Hash, recordTestEth, testEthMessage, TESTETH, testEthOf } from "../src/testeth.js";

const NOW = Date.UTC(2026, 11, 1, 12);
const kp = KeyPair.fromRandom("ed25519");
function signed(account = "visitor.testnet", chain = "base-sepolia", atMs = NOW, key = kp, nonceByte = 7) {
  const nonce = Buffer.alloc(32, nonceByte);
  const sig = key.sign(nep413Hash(testEthMessage(chain, account, atMs), nonce, TESTETH.recipient));
  return JSON.stringify({ account, publicKey: key.getPublicKey().toString(), signature: Buffer.from(sig.signature).toString("base64"), nonce: nonce.toString("base64"), atMs });
}

describe("test ETH requests", () => {
  it("passes a request signed by the account's key, keyed per chain, account and day", () => {
    const r = checkTestEthRequest(signed(), "base-sepolia", freshTestEth(), NOW);
    expect(r.ok && r.key).toBe("base-sepolia:visitor.testnet:2026-12-01");
  });
  it("refuses a signature for another chain, account or message time", () => {
    expect(checkTestEthRequest(signed("visitor.testnet", "arbitrum-sepolia"), "base-sepolia", freshTestEth(), NOW).ok).toBe(false);
    const other = JSON.parse(signed());
    expect(checkTestEthRequest(JSON.stringify({ ...other, account: "someone.testnet" }), "base-sepolia", freshTestEth(), NOW).ok).toBe(false);
    expect(checkTestEthRequest(JSON.stringify({ ...other, atMs: NOW + 1 }), "base-sepolia", freshTestEth(), NOW).ok).toBe(false);
  });
  it("refuses a key that didn't sign it", () => {
    const j = JSON.parse(signed());
    expect(checkTestEthRequest(JSON.stringify({ ...j, publicKey: KeyPair.fromRandom("ed25519").getPublicKey().toString() }), "base-sepolia", freshTestEth(), NOW)).toMatchObject({ ok: false, status: 403 });
  });
  it("refuses an old message, a reused nonce, a mainnet account and junk", () => {
    expect(checkTestEthRequest(signed("visitor.testnet", "base-sepolia", NOW - 11 * 60_000), "base-sepolia", freshTestEth(), NOW).ok).toBe(false);
    const st = freshTestEth();
    st.nonces[Buffer.alloc(32, 7).toString("base64")] = NOW;
    expect(checkTestEthRequest(signed(), "base-sepolia", st, NOW)).toMatchObject({ ok: false, status: 409 });
    expect(checkTestEthRequest(signed("visitor.near"), "base-sepolia", freshTestEth(), NOW).ok).toBe(false);
    expect(checkTestEthRequest("{", "base-sepolia", freshTestEth(), NOW).ok).toBe(false);
  });
});

describe("test ETH limits", () => {
  const RICH = 10n ** 18n;
  it("once per account per day: the second ask returns the first send", () => {
    const st = freshTestEth();
    expect(checkTestEthLimits(st, "k", NOW, RICH).ok).toBe(true);
    recordTestEth(st, "k", "n1", NOW, "0xhome");
    st.served.k = { ...st.served.k, state: "sent", hash: "0xabc" };
    expect(checkTestEthLimits(st, "k", NOW + 1000, RICH)).toMatchObject({ ok: false, status: 429, already: { hash: "0xabc", to: "0xhome" } });
  });
  it("a send recorded but not confirmed (a restart mid-send) is never sent again", () => {
    const st = freshTestEth();
    recordTestEth(st, "k", "n1", NOW, "0xhome");
    expect(checkTestEthLimits(st, "k", NOW + 5000, RICH).ok).toBe(false);
  });
  it("stops at the day's total and keeps the demo's reserve", () => {
    const st = freshTestEth();
    for (let i = 0; i < TESTETH.perDay; i++) recordTestEth(st, `k${i}`, `n${i}`, NOW, "0x");
    expect(checkTestEthLimits(st, "new", NOW, RICH)).toMatchObject({ ok: false, status: 429 });
    expect(checkTestEthLimits(freshTestEth(), "new", NOW, TESTETH.reserveFloorWei)).toMatchObject({ ok: false, status: 503 });
  });
});

describe("Sepolia test ETH (gas for stewards on the Sepolia market)", () => {
  it("is smaller and capped at 10 a day; the other chains keep their limits", () => {
    expect(testEthOf("sepolia")).toEqual({ amountWei: 10n ** 16n, perDay: 10 });
    expect(testEthOf("base-sepolia")).toEqual({ amountWei: TESTETH.amountWei, perDay: TESTETH.perDay });
    const st = freshTestEth();
    const now = Date.parse("2026-12-03T10:00:00Z");
    st.day = "2026-12-03";
    st.today = 10;
    expect(checkTestEthLimits(st, "sepolia:x", now, 10n ** 19n, "sepolia")).toMatchObject({ ok: false, status: 429 });
    expect(checkTestEthLimits(st, "base-sepolia:x", now, 10n ** 19n, "base-sepolia").ok).toBe(true);
  });
  it("keeps the demo's reserve floor", () => {
    expect(checkTestEthLimits(freshTestEth(), "k", Date.now(), TESTETH.reserveFloorWei + 10n ** 16n - 1n, "sepolia")).toMatchObject({ ok: false, status: 503 });
    expect(checkTestEthLimits(freshTestEth(), "k", Date.now(), TESTETH.reserveFloorWei + 10n ** 16n, "sepolia").ok).toBe(true);
  });
});
