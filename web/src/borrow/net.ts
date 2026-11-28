// The borrower screen's reads and sends: NEAR views over public RPC, the return value of a wallet
// call (the MPC signature included), EVM reads on each chain from the shared registry, and the NEAR
// Intents 1Click API. Nothing here decides money: the contract decides on verified proofs, and an
// arrival is a balance read on the destination chain, never 1Click's word.
import { createPublicClient, fallback, http, parseAbi, recoverAddress, type Address, type Hex, type PublicClient } from "viem";
import { chainByKey, type ChainKey } from "../../../stewards/src/chains";
import { addressFromDerivedKey, evmSignature, HOME_PATH, signArgs, type MpcSignature } from "../../../stewards/src/mpccore";
import { nearCall, outcomeHash } from "../wallet/near";
import { BORROW_NET, type Net } from "./logic";

// ───────────── NEAR ─────────────

async function rpc(net: Net, method: string, params: unknown): Promise<any> {
  for (let i = 0; i < 4; i++) {
    const r = await fetch(BORROW_NET[net].nearRpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    if (r.status === 429) {
      await new Promise((res) => setTimeout(res, 1200 * (i + 1)));
      continue;
    }
    const j = await r.json();
    if (j.error) throw new Error(j.error?.cause?.name ?? j.error?.message ?? "NEAR RPC error");
    return j.result;
  }
  throw new Error("NEAR RPC is rate-limiting: try again in a moment");
}
/** A view call on any NEAR contract (null when the contract returns nothing). */
export async function nearView<T>(net: Net, contract: string, method: string, args: object = {}): Promise<T> {
  const r = await rpc(net, "query", { request_type: "call_function", finality: "final", account_id: contract, method_name: method, args_base64: btoa(JSON.stringify(args)) });
  if (r.error) throw new Error(String(r.error));
  const text = new TextDecoder().decode(new Uint8Array(r.result));
  return (text ? JSON.parse(text) : null) as T;
}
export const steadView = <T>(net: Net, method: string, args: object = {}) => nearView<T>(net, BORROW_NET[net].contract, method, args);

/** NEAR balance of an account (yocto), or 0 when it doesn't exist. */
export async function nearBalance(net: Net, account: string): Promise<bigint> {
  try {
    const r = await rpc(net, "query", { request_type: "view_account", finality: "final", account_id: account });
    return BigInt(r.amount);
  } catch {
    return 0n;
  }
}
/** A NEP-141 token balance. */
export const ftBalance = async (net: Net, token: string, account: string) => BigInt((await nearView<string>(net, token, "ft_balance_of", { account_id: account })) ?? "0");

/** The return value of a call the wallet sent: from the outcome it returned, else read by hash (wallets
 *  that redirect, or return before a yield/resume call such as the MPC signature finishes). */
export async function callResult<T>(net: Net, outcome: any, signer: string): Promise<{ hash: string | null; value: T }> {
  const fromOutcome = outcome?.status?.SuccessValue;
  const hash = outcomeHash(outcome);
  if (typeof fromOutcome === "string" && fromOutcome) return { hash, value: JSON.parse(atob(fromOutcome)) as T };
  if (outcome?.status?.Failure) throw new Error(failureText(outcome.status.Failure));
  if (!hash) throw new Error("the wallet returned no transaction: check your wallet's activity");
  for (let i = 0; i < 40; i++) {
    try {
      const r = await rpc(net, "tx", { tx_hash: hash, sender_account_id: signer, wait_until: "FINAL" });
      if (r?.status?.Failure) throw new Error(failureText(r.status.Failure));
      const sv = r?.status?.SuccessValue;
      if (typeof sv === "string") return { hash, value: (sv ? JSON.parse(atob(sv)) : null) as T };
    } catch (e) {
      if (/panicked|Failure|refused/i.test((e as Error).message)) throw e;
    }
    await new Promise((res) => setTimeout(res, 2000));
  }
  throw new Error(`no result yet for ${hash}: check it on NearBlocks`);
}
function failureText(f: unknown): string {
  const s = JSON.stringify(f);
  return s.match(/Smart contract panicked: ([^"\\]+)/)?.[1] ?? s.slice(0, 200);
}

/** The account's home address, derived by the MPC contract (a view). */
export async function homeOf(net: Net, account: string): Promise<Address> {
  const key = await nearView<string>(net, BORROW_NET[net].mpc, "derived_public_key", { path: HOME_PATH, predecessor: account, domain_id: 0 });
  return addressFromDerivedKey(key);
}
/** Ask the MPC network, through the user's NEAR wallet, to sign a 32-byte payload for their home address.
 *  Some wallets send the request but fail while reading back its result (the signature arrives through
 *  NEAR's yield/resume): then the page finds the account's latest sign transactions itself and takes
 *  the one whose signature recovers to `home` for this payload. Nothing is signed twice. */
export async function mpcSign(net: Net, account: string, payload: Hex, home: Address): Promise<{ hash: string | null; sig: MpcSignature }> {
  const since = Date.now() - 60_000;
  try {
    const out = await nearCall(BORROW_NET[net].mpc, "sign", signArgs(payload), 150n, 1n);
    const { hash, value } = await callResult<MpcSignature>(net, out, account);
    if (!value?.big_r) throw new Error("the MPC network returned no signature");
    return { hash, sig: value };
  } catch (e) {
    if (/reject|cancel|denied|closed/i.test((e as Error).message)) throw e; // the user said no: nothing was sent
    const found = await findSignature(net, account, payload, home, since);
    if (found) return found;
    throw e;
  }
}
async function findSignature(net: Net, account: string, payload: Hex, home: Address, since: number): Promise<{ hash: string; sig: MpcSignature } | null> {
  const api = net === "mainnet" ? "https://api.nearblocks.io" : "https://api-testnet.nearblocks.io";
  for (let i = 0; i < 12; i++) {
    const r = await fetch(`${api}/v1/account/${account}/txns?per_page=10`).then((x) => (x.ok ? x.json() : null)).catch(() => null);
    const cands = ((r?.txns ?? []) as any[]).filter((t) => t.receiver_account_id === BORROW_NET[net].mpc && Number(BigInt(t.block_timestamp ?? "0") / 1_000_000n) >= since);
    for (const t of cands) {
      try {
        const { value } = await callResult<MpcSignature>(net, { transaction: { hash: t.transaction_hash } }, account);
        if (!value?.big_r) continue;
        const sig = evmSignature(value);
        const who = await recoverAddress({ hash: payload, signature: { r: sig.r, s: sig.s, yParity: sig.yParity } });
        if (who.toLowerCase() === home.toLowerCase()) return { hash: t.transaction_hash, sig: value };
      } catch {
        /* not this one */
      }
    }
    await new Promise((res) => setTimeout(res, 3000));
  }
  return null;
}

// ───────────── EVM ─────────────

const clients = new Map<ChainKey, PublicClient>();
/** A public client for a chain, over its registry RPCs (reads and broadcasting signed bytes only). */
export function evm(chain: ChainKey): PublicClient {
  let c = clients.get(chain);
  if (!c) {
    const info = chainByKey(chain);
    if (!info || info.id === null || !info.rpcs.length) throw new Error(`no RPC for ${chain}`);
    c = createPublicClient({ chain: { id: info.id, name: info.name, nativeCurrency: { name: info.native, symbol: info.native, decimals: 18 }, rpcUrls: { default: { http: info.rpcs } } }, transport: fallback(info.rpcs.map((u) => http(u, { timeout: 15_000 }))) }) as PublicClient;
    clients.set(chain, c);
  }
  return c;
}
const erc20 = parseAbi(["function balanceOf(address) view returns (uint256)"]);
const poolAbi = parseAbi(["function getUserAccountData(address) view returns (uint256,uint256,uint256,uint256,uint256,uint256)"]);
export const nativeBalance = (chain: ChainKey, a: Address) => evm(chain).getBalance({ address: a });
export const tokenBalance = (chain: ChainKey, token: Address, a: Address) => evm(chain).readContract({ address: token, abi: erc20, functionName: "balanceOf", args: [a] }) as Promise<bigint>;
export async function accountData(chain: ChainKey, pool: Address, a: Address) {
  const d = (await evm(chain).readContract({ address: pool, abi: poolAbi, functionName: "getUserAccountData", args: [a] })) as readonly bigint[];
  return { collateralBase: d[0], debtBase: d[1], ltBps: Number(d[3]), hfWad: d[5] };
}
/** Fees for a home transaction: twice the base fee plus a small tip (unused gas is not charged). */
export async function homeFees(chain: ChainKey, a: Address) {
  const c = evm(chain);
  const [nonce, f] = await Promise.all([c.getTransactionCount({ address: a, blockTag: "pending" }), c.estimateFeesPerGas()]);
  const tip = f.maxPriorityFeePerGas ?? 1_000_000n;
  return { nonce, maxFeePerGas: (f.maxFeePerGas ?? 0n) * 2n + tip, maxPriorityFeePerGas: tip };
}
export async function broadcast(chain: ChainKey, signed: Hex): Promise<{ hash: Hex; ok: boolean; block: bigint }> {
  const c = evm(chain);
  const hash = await c.sendRawTransaction({ serializedTransaction: signed });
  const rc = await c.waitForTransactionReceipt({ hash, timeout: 180_000 });
  return { hash, ok: rc.status === "success", block: rc.blockNumber };
}

// ───────────── NEAR Intents (1Click) ─────────────

const ONECLICK = "https://1click.chaindefuser.com/v0";
export type OneClickQuote = { depositAddress?: string; amountIn: string; minAmountIn?: string; amountInFormatted?: string; amountInUsd?: string; amountOut: string; amountOutUsd?: string; timeEstimate?: number; deadline?: string };
export async function oneClickQuote(body: object): Promise<OneClickQuote> {
  const r = await fetch(`${ONECLICK}/quote`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.quote) throw new Error(`NEAR Intents: ${j.message ?? `no quote (HTTP ${r.status})`}`);
  return j.quote as OneClickQuote;
}
export async function oneClickStatus(depositAddress: string): Promise<{ status: string; destinationTx?: string; refundTx?: string }> {
  const r = await fetch(`${ONECLICK}/status?depositAddress=${encodeURIComponent(depositAddress)}`);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`NEAR Intents status: ${j.message ?? r.status}`);
  const d = j.swapDetails ?? {};
  return { status: String(j.status), destinationTx: d.destinationChainTxHashes?.[0]?.hash, refundTx: d.refundedTxHash ?? undefined };
}
/** Tell 1Click about the deposit transaction (speeds up detection; harmless if it already saw it). */
export async function oneClickSubmit(depositAddress: string, txHash: string, nearSender?: string) {
  await fetch(`${ONECLICK}/deposit/submit`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ txHash, depositAddress, ...(nearSender ? { nearSenderAccount: nearSender } : {}) }) }).catch(() => undefined);
}

const reserveAbi = parseAbi(["function getReserveData(address) view returns ((uint256,uint128,uint128,uint128,uint128,uint128,uint40,uint16,address,address,address,address,uint128,uint128,uint128))"]);
const aTokens = new Map<string, Address>();
/** The aToken of a reserve (read once from the Pool). */
export async function aTokenOf(chain: ChainKey, pool: Address, asset: Address): Promise<Address> {
  const k = `${chain}:${asset.toLowerCase()}`;
  if (!aTokens.has(k)) {
    const r = (await evm(chain).readContract({ address: pool, abi: reserveAbi, functionName: "getReserveData", args: [asset] })) as readonly unknown[];
    aTokens.set(k, (r as any)[8] as Address);
  }
  return aTokens.get(k)!;
}
const debtTokens = new Map<string, Address>();
/** The variable-debt token of a reserve: its balance is the exact debt in the asset's own units. */
export async function debtTokenOf(chain: ChainKey, pool: Address, asset: Address): Promise<Address> {
  const k = `${chain}:${asset.toLowerCase()}`;
  if (!debtTokens.has(k)) {
    const r = (await evm(chain).readContract({ address: pool, abi: reserveAbi, functionName: "getReserveData", args: [asset] })) as readonly unknown[];
    debtTokens.set(k, (r as any)[10] as Address);
  }
  return debtTokens.get(k)!;
}
