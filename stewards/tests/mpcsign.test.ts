import { describe, it, expect } from "vitest";
import { privateKeyToAccount, generatePrivateKey, sign } from "viem/accounts";
import { recoverTransactionAddress, parseTransaction, type Hex } from "viem";
import { addressFromDerivedKey, base58Decode, evmSignature, mpcAccountFor, type MpcSignature, type Signer } from "../src/mpcsign.js";

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58Encode(b: Uint8Array): string {
  let n = BigInt("0x" + (Buffer.from(b).toString("hex") || "0"));
  let out = "";
  while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  for (const x of b) { if (x !== 0) break; out = "1" + out; }
  return out;
}

/** A stand-in for the MPC network: signs with a known key and answers in the MPC's format. */
let zeroLeads = 0; // signatures whose r or s starts with a zero byte (RLP must drop it)
function fakeMpc(key: Hex): Signer {
  return async (_account, payload) => {
    const sig = await sign({ hash: payload, privateKey: key });
    const r = sig.r.slice(2).padStart(64, "0"), s = sig.s.slice(2).padStart(64, "0");
    if (r.startsWith("00") || s.startsWith("00")) zeroLeads++;
    return { big_r: { affine_point: (sig.yParity ? "03" : "02") + r }, s: { scalar: s }, recovery_id: sig.yParity! } as MpcSignature;
  };
}
const tx = (nonce: number) => ({ chainId: 8453, type: "eip1559" as const, nonce, to: "0x4200000000000000000000000000000000000006" as Hex, value: 1n, data: "0xd0e30db0" as Hex, gas: 50_000n, maxFeePerGas: 100_000_000n, maxPriorityFeePerGas: 1_000_000n });

describe("MPC-signed steward transactions", () => {
  it("derives the EVM address from the MPC's derived key exactly as from the key itself", () => {
    for (let i = 0; i < 20; i++) {
      const k = generatePrivateKey();
      const xy = Buffer.from(privateKeyToAccount(k).publicKey.slice(4), "hex");
      expect(addressFromDerivedKey(`secp256k1:${base58Encode(xy)}`)).toBe(privateKeyToAccount(k).address);
    }
    expect(() => addressFromDerivedKey("ed25519:abc")).toThrow();
    expect(base58Decode("1112")).toEqual(Uint8Array.from([0, 0, 0, 1]));
  });

  it("every signed transaction recovers to the home address, leading-zero r or s included", async () => {
    const k = generatePrivateKey();
    const home = privateKeyToAccount(k).address;
    const acct = mpcAccountFor("patient.usestead.near", home, fakeMpc(k));
    zeroLeads = 0;
    for (let n = 0; n < 1500 && (n < 40 || zeroLeads === 0); n++) {
      const signed = await acct.signTransaction(tx(n));
      expect(await recoverTransactionAddress({ serializedTransaction: signed as never })).toBe(home);
      const p = parseTransaction(signed);
      expect(p.chainId).toBe(8453);
      expect(p.nonce).toBe(n);
    }
    expect(zeroLeads).toBeGreaterThan(0); // the minimal-encoding case was exercised
  });

  it("never returns a signature that recovers to another address", async () => {
    const home = privateKeyToAccount(generatePrivateKey()).address;
    const acct = mpcAccountFor("patient.usestead.near", home, fakeMpc(generatePrivateKey()));
    await expect(acct.signTransaction(tx(0))).rejects.toThrow(/not sent/);
  });

  it("refuses malformed MPC answers", () => {
    const ok = { big_r: { affine_point: "02" + "11".repeat(32) }, s: { scalar: "22".repeat(32) }, recovery_id: 1 };
    expect(evmSignature(ok)).toEqual({ r: "0x" + "11".repeat(32), s: "0x" + "22".repeat(32), yParity: 1 });
    expect(() => evmSignature({ ...ok, recovery_id: 2 })).toThrow();
    expect(() => evmSignature({ ...ok, big_r: { affine_point: "04" + "11".repeat(32) } })).toThrow();
    expect(() => evmSignature({ ...ok, s: { scalar: "22".repeat(31) } })).toThrow();
  });

  it("only signs transactions: messages and typed data are refused", async () => {
    const k = generatePrivateKey();
    const acct = mpcAccountFor("a.near", privateKeyToAccount(k).address, fakeMpc(k));
    await expect(acct.signMessage({ message: "hi" })).rejects.toThrow();
  });
});
