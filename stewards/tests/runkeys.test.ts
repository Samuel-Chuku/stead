// The Run a steward page's key maker (WebCrypto, no library) makes keys NEAR and the desk accept.
import { describe, expect, it } from "vitest";
import { KeyPair } from "near-api-js";
import { base58, makeNearKey } from "../../web/src/run/keys.js";
import { signNep413, verifyNep413 } from "../src/swarm.js";

describe("the browser's steward key", () => {
  it("is a NEAR ed25519 key whose public half matches, and signs what the desk checks", async () => {
    const k = await makeNearKey();
    expect(KeyPair.fromString(k.secretKey as any).getPublicKey().toString()).toBe(k.publicKey);
    const s = signNep413(k.secretKey, "Stead steward report {}");
    expect(s.publicKey).toBe(k.publicKey);
    expect(verifyNep413("Stead steward report {}", s.nonce, k.publicKey, s.signature)).toBe(true);
  });
  it("base58 keeps leading zero bytes", () => {
    expect(base58(new Uint8Array([0, 0, 1]))).toBe("112");
  });
});
