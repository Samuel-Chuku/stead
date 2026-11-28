// The browser-safe part of MPC signing (viem only, no NEAR client): the home path, decoding a derived
// key into an EVM address, turning an MPC signature into an EVM one, and a viem account whose every
// signature is checked against the expected address before it can be used. The bots (mpcsign.ts) and
// the site share it.
import { toAccount } from "viem/accounts";
import { createWalletClient, keccak256, serializeTransaction, getAddress, type Address, type Hex, type WalletClient, type TransactionSerializable, type Transport, type Chain } from "viem";

/** MPC derivation path of every account's home address (the contract uses the same one). */
export const HOME_PATH = "stead-home";

/** The arguments of the MPC contract's `sign` for a 32-byte payload under the home path. */
export const signArgs = (payload: Hex) => ({ request: { path: HOME_PATH, payload_v2: { Ecdsa: payload.replace(/^0x/, "") }, domain_id: 0 } });

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
/** Base58 (Bitcoin alphabet, as NEAR uses) → bytes. */
export function base58Decode(s: string): Uint8Array {
  let n = 0n;
  for (const c of s) {
    const i = B58.indexOf(c);
    if (i < 0) throw new Error("bad base58");
    n = n * 58n + BigInt(i);
  }
  const hex = n === 0n ? "" : n.toString(16).padStart(Math.ceil(n.toString(16).length / 2) * 2, "0");
  const lead = s.match(/^1*/)![0].length;
  return Uint8Array.from([...new Array(lead).fill(0), ...(hex.match(/../g) ?? []).map((h) => parseInt(h, 16))]);
}

/** `secp256k1:<base58 of the 64-byte X‖Y>` → the EVM address (keccak of X‖Y, last 20 bytes). */
export function addressFromDerivedKey(key: string): Address {
  if (!key.startsWith("secp256k1:")) throw new Error("not a secp256k1 key");
  const xy = base58Decode(key.slice("secp256k1:".length));
  if (xy.length !== 64) throw new Error(`derived key must be 64 bytes, got ${xy.length}`);
  return getAddress(`0x${keccak256(xy).slice(-40)}`);
}

/** The MPC sign response → an EVM signature. r is the x coordinate of the compressed big R; viem
 *  trims leading zero bytes of r and s when it serializes (minimal big-endian, as RLP requires). */
export type MpcSignature = { big_r: { affine_point: string }; s: { scalar: string }; recovery_id: number };
export function evmSignature(r: MpcSignature): { r: Hex; s: Hex; yParity: number } {
  const R = r.big_r.affine_point.replace(/^0x/, ""), S = r.s.scalar.replace(/^0x/, "");
  if (R.length !== 66 || !/^0[23]/.test(R) || S.length !== 64) throw new Error("bad MPC signature lengths");
  if (r.recovery_id !== 0 && r.recovery_id !== 1) throw new Error(`bad recovery id ${r.recovery_id}`);
  return { r: `0x${R.slice(2)}`, s: `0x${S}`, yParity: r.recovery_id };
}

/** Asks the MPC network to sign a 32-byte payload as `nearAccount` with the home path. */
export type Signer = (nearAccount: string, payload: Hex) => Promise<MpcSignature>;

/** A viem account for `address`, whose transactions are signed by MPC as `nearAccount`. Each
 *  signature is checked against `address` before it is used (a wrong path or account never sends). */
export function mpcAccountFor(nearAccount: string, address: Address, sign: Signer) {
  return toAccount({
    address,
    async signMessage() {
      throw new Error("MPC wallet signs transactions only");
    },
    async signTypedData() {
      throw new Error("MPC wallet signs transactions only");
    },
    async signTransaction(tx, opts) {
      const ser = (opts?.serializer ?? serializeTransaction) as (t: TransactionSerializable, s?: { r: Hex; s: Hex; yParity: number }) => Hex;
      const unsigned = ser(tx as TransactionSerializable);
      const sig = evmSignature(await sign(nearAccount, keccak256(unsigned)));
      const signed = ser(tx as TransactionSerializable, sig);
      const { recoverTransactionAddress } = await import("viem");
      const from = await recoverTransactionAddress({ serializedTransaction: signed as never });
      if (from.toLowerCase() !== address.toLowerCase()) throw new Error(`MPC signature recovers to ${from}, not ${address}: not sent`);
      return signed;
    },
  });
}

/** A wallet client like `wallet(key)`, but MPC-signed: same shape, so callers don't change. */
export function mpcWallet(nearAccount: string, address: Address, chain: Chain, transport: Transport, sign: Signer): WalletClient & { address: Address } {
  const w = createWalletClient({ account: mpcAccountFor(nearAccount, address, sign), chain, transport });
  return Object.assign(w, { address });
}
