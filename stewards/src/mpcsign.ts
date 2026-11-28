// EVM transactions signed by NEAR's MPC network instead of a local key. The signer is the steward's
// (or any account's) own NEAR account, with the fixed home path: the address is the account's home
// address on every EVM chain, and only that NEAR account can sign for it. No EVM private key exists.
// The browser-safe part lives in mpccore.ts; this adds the bots' NEAR client.
import type { Address } from "viem";
import { call, viewAt, TGAS } from "./near.js";
import { HOME_PATH, signArgs, addressFromDerivedKey, type MpcSignature, type Signer } from "./mpccore.js";
export { HOME_PATH, signArgs, base58Decode, addressFromDerivedKey, evmSignature, mpcAccountFor, mpcWallet, type MpcSignature, type Signer } from "./mpccore.js";

/** NEAR MPC signer: `v1.signer` on mainnet, `v1.signer-prod.testnet` on testnet. */
export const mpcAccount = (network: "mainnet" | "testnet") => process.env.NEAR_MPC_ACCOUNT || (network === "mainnet" ? "v1.signer" : "v1.signer-prod.testnet");
/** The MPC sign call: 1 yoctoNEAR deposit (refunded by the signer's own rules), generous gas for its yield/resume. */
const SIGN_GAS = 100n * TGAS;
const SIGN_DEPOSIT = 1n;

/** The home address of `nearAccount`, derived by the MPC contract itself (a view). */
export async function deriveHome(nearAccount: string, mpc: string): Promise<Address> {
  const key = await viewAt<string>(mpc, "derived_public_key", { path: HOME_PATH, predecessor: nearAccount, domain_id: 0 });
  return addressFromDerivedKey(key);
}

export const mpcSigner = (mpc: string): Signer => async (nearAccount, payload) => {
  const r = await call<MpcSignature>(nearAccount, "sign", signArgs(payload), { contract: mpc, gas: SIGN_GAS, deposit: SIGN_DEPOSIT });
  if (!r.value?.big_r) throw new Error(`MPC sign returned no signature (NEAR tx ${r.hash})`);
  return r.value;
};
