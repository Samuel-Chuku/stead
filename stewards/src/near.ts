// Thin NEAR helpers over near-api-js 7: views, calls with tx hash + events + return value.
import { Account, JsonRpcProvider, PublicKey, actions } from "near-api-js";
import { cfg, nearKey } from "./config.js";
import { isNonceUsed, sendSigned, type TxNode } from "./txsend.js";
import { hostOf, nodeOrder } from "./rpcs.js";

export const provider = new JsonRpcProvider({ url: cfg.nearRpc });
const txProvider = cfg.nearTxRpc === cfg.nearRpc ? provider : new JsonRpcProvider({ url: cfg.nearTxRpc });
/** Views fail over to these, in order, when the main view RPC keeps failing (comma-separated
 *  NEAR_RPC_FALLBACK). A view is read-only, so asking another node is always safe. */
const fallbacks = cfg.nearFallback.split(",").map((u) => u.trim()).filter((u) => u && u !== cfg.nearRpc).map((url) => new JsonRpcProvider({ url }));
/** Transactions sent per node host since the last report (each send attempt, resends included). */
export const txStats = new Map<string, number>();
/** A send node that counts its sends. */
const counted = (pr: JsonRpcProvider, url: string): TxNode => ({
  sendTransactionUntil: (s: any, w: any) => {
    txStats.set(hostOf(url), (txStats.get(hostOf(url)) ?? 0) + 1);
    return (pr as any).sendTransactionUntil(s, w);
  },
  viewTransactionStatus: (a: any) => (pr as any).viewTransactionStatus(a),
});
/** Where a signed transaction goes: the tx RPC first, then the fallbacks (the same bytes each time). */
const fallbackUrls = cfg.nearFallback.split(",").map((u) => u.trim()).filter((u) => u && u !== cfg.nearRpc);
const txNodes: TxNode[] = [counted(txProvider, cfg.nearTxRpc), ...fallbacks.map((f, i) => ({ f, url: fallbackUrls[i] })).filter((x) => x.url !== cfg.nearTxRpc).map((x) => counted(x.f, x.url))];
const accounts = new Map<string, Account>();
/** Views go to the main node first, then the backups in order. A node that answers "rate limited" rests
 *  for REST_MS and the next takes its turn at once (no waiting on a throttled node). */
const viewNodes = [{ url: cfg.nearRpc, pr: provider }, ...cfg.nearFallback.split(",").map((u) => u.trim()).filter((u) => u && u !== cfg.nearRpc).map((url) => ({ url, pr: new JsonRpcProvider({ url }) }))];
export const REST_MS = 2 * 60_000;
const restUntil = new Map<string, number>();
/** Views answered per node host since the last report. */
export const nodeStats = new Map<string, number>();
async function askNodes<T>(fn: (pr: JsonRpcProvider) => Promise<T>): Promise<T> {
  let last: unknown;
  for (const n of nodeOrder(viewNodes, restUntil, Date.now())) {
    try {
      // a network error or a stall is retried once on the same node; a rate limit moves on at once
      const r = await withRetry(() => withTimeout(fn(n.pr)), 2, true, false);
      nodeStats.set(hostOf(n.url), (nodeStats.get(hostOf(n.url)) ?? 0) + 1);
      return r;
    } catch (e) {
      last = e;
      if (is429(e)) restUntil.set(n.url, Date.now() + REST_MS);
    }
  }
  throw last;
}

export function account(id: string): Account {
  let a = accounts.get(id);
  if (!a) {
    a = new Account(id, txProvider, nearKey(id) as any);
    accounts.set(id, a);
  }
  return a;
}

const is429 = (e: unknown) => /-429|Rate limits exceeded|Too Many Requests/i.test(String((e as Error)?.message ?? e));

/** Retry on RPC rate limiting (429), with backoff. A 429 rejects the request before it runs, so
 *  retrying a transaction can't double-apply it. */
const isNetwork = (e: unknown) => /fetch failed|ECONNRESET|ETIMEDOUT|socket hang up/i.test(String((e as Error)?.message ?? e));

/** A view that hasn't answered in this long is treated as a network failure (retried, then the next
 *  node): one stalled answer must not freeze a bot. Transactions are not limited this way. */
export const VIEW_TIMEOUT_MS = 8_000; // a view answers in well under a second when the node is healthy
export function withTimeout<T>(p: Promise<T>, ms = VIEW_TIMEOUT_MS): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p, new Promise<never>((_, no) => (t = setTimeout(() => no(new Error(`ETIMEDOUT: no answer in ${ms / 1000} s`)), ms)))]).finally(() => clearTimeout(t));
}

export async function withRetry<T>(fn: () => Promise<T>, tries = 8, retryNetwork = false, retry429 = true): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      // views also retry network errors; transactions don't (the tx may have gone through)
      if (!((retry429 && is429(e)) || (retryNetwork && isNetwork(e))) || i + 1 >= tries) throw e;
      await new Promise((r) => setTimeout(r, Math.min(15_000, 500 * 2 ** i) + Math.random() * 300));
    }
  }
}

// Views are shared by the keeper and every in-process steward: one cache with in-flight
// coalescing keeps the public RPC under its rate limit. Live state is cached 1.5 s; values only
// the contract owner changes (parameters, markets, roles, payouts) for minutes, since a 24/7 bot
// would otherwise re-read them every tick. Any call clears the cache.
const VIEW_TTL_MS = 1500;
export const SLOW_VIEWS: Record<string, number> = {
  get_params: 10 * 60_000,
  get_market: 10 * 60_000,
  get_verify_config: 10 * 60_000,
  get_steward_deposit: 10 * 60_000,
  get_roles: 2 * 60_000, // stewards join any time: a new one is seen within 2 min
  get_removed_stewards: 2 * 60_000,
  get_evm_payout: 2 * 60_000,
};
const viewCache = new Map<string, { at: number; ttl: number; p: Promise<unknown> }>();

/** Views sent to the RPC (not served from the cache), by method, since the last report. */
export const viewStats = new Map<string, number>();

export async function view<T>(method: string, args: Record<string, unknown> = {}): Promise<T> {
  const k = `${method}:${JSON.stringify(args)}`;
  const hit = viewCache.get(k);
  if (hit && Date.now() - hit.at < hit.ttl) return hit.p as Promise<T>;
  viewStats.set(method, (viewStats.get(method) ?? 0) + 1);
  // one node only: keep the old patient retries (nothing else to move on to)
  const p = viewNodes.length > 1
    ? askNodes((pr) => pr.callFunction({ contractId: cfg.contract, method, args }))
    : withRetry(() => withTimeout(provider.callFunction({ contractId: cfg.contract, method, args })), 8, true);
  viewCache.set(k, { at: Date.now(), ttl: SLOW_VIEWS[method] ?? VIEW_TTL_MS, p });
  p.catch(() => viewCache.delete(k));
  return p as Promise<T>;
}

/** A view on another contract (e.g. a token's storage_balance_of): uncached, with the same fallbacks. */
export async function viewAt<T>(contractId: string, method: string, args: Record<string, unknown> = {}): Promise<T> {
  return (viewNodes.length > 1
    ? askNodes((pr) => pr.callFunction({ contractId, method, args }))
    : withRetry(() => withTimeout(provider.callFunction({ contractId, method, args })), 8, true)) as Promise<T>;
}

/** The logs of every receipt of a transaction so far (it may still be running). */
export async function txLogs(hash: string, sender: string): Promise<string[]> {
  const r: any = await withRetry(() => (provider as any).sendJsonRpc("EXPERIMENTAL_tx_status", { tx_hash: hash, sender_account_id: sender, wait_until: "NONE" }), 3, true);
  return (r?.receipts_outcome ?? []).flatMap((o: any) => o.outcome?.logs ?? []);
}

/** One line per period: how many views went to the RPC, busiest methods first. */
export function viewReport(periodMs: number): string {
  const total = [...viewStats.values()].reduce((a, b) => a + b, 0);
  const top = [...viewStats.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([m, n]) => `${m} ${n}`).join(", ");
  viewStats.clear();
  const byNode = [...nodeStats.entries()].sort((a, b) => b[1] - a[1]).map(([h, n]) => `${h} ${n}`).join(", ");
  nodeStats.clear();
  const txTotal = [...txStats.values()].reduce((a, b) => a + b, 0);
  const txByNode = [...txStats.entries()].sort((a, b) => b[1] - a[1]).map(([h, n]) => `${h} ${n}`).join(", ");
  txStats.clear();
  return `${total} NEAR views in ${Math.round(periodMs / 60_000)} min (≈${Math.round((total * 86_400_000) / periodMs)}/day)${top ? `: ${top}` : ""}${byNode ? ` · by node: ${byNode}` : ""} · ${txTotal} NEAR txs sent${txByNode ? ` (${txByNode})` : ""}`;
}

export interface CallResult<T = unknown> {
  hash: string;
  value: T | undefined;
  events: { event: string; data: any }[];
  logs: string[];
}

/** One contract call as sent: who signed it, the method, the arguments, and how it ended. */
export interface CallRecord {
  signer: string;
  contract: string;
  method: string;
  args: Record<string, unknown>;
  hash?: string; // missing only when the transaction never reached a node
  sentAt: string; // ISO time the call was sent (it lands a second or two later)
  ok: boolean;
  error?: string;
}
/** Listeners told about every contract call (an evidence trail records them all, by every actor). */
export const callListeners: ((c: CallRecord) => void)[] = [];
function tell(c: CallRecord) {
  for (const l of callListeners) {
    try {
      l(c);
    } catch {
      /* a listener never breaks a call */
    }
  }
}

export const TGAS = 1_000_000_000_000n;
export const NEAR = 10n ** 24n;

/** Call the Stead contract as `signer`. Waits for every receipt (MPC callbacks included). Throws
 *  with the contract's panic message on failure. */
export async function call<T = unknown>(signer: string, method: string, args: Record<string, unknown>, opts: { gas?: bigint; deposit?: bigint; contract?: string; waitUntil?: "INCLUDED_FINAL" | "FINAL" } = {}): Promise<CallResult<T>> {
  viewCache.clear();
  // another contract (e.g. USDC's ft_transfer for NEAR Intents) goes through the same path, so the
  // evidence trail records it like every Stead call
  const contractId = opts.contract ?? cfg.contract;
  const sent = { signer, contract: contractId, method, args, sentAt: new Date().toISOString() };
  let res: any;
  try {
    // sign once, then resend the same bytes through gateway errors (never a second signature: see
    // txsend.ts); a stale nonce on the first send is re-signed once, as near-api-js itself does
    const acc = account(signer);
    const sign = () => acc.createSignedTransaction({ receiverId: contractId, actions: [actions.functionCall(method, args, opts.gas ?? 100n * TGAS, opts.deposit ?? 0n)] });
    let signed = await withRetry(sign, 8, true);
    const send = (s: typeof signed) => sendSigned(s, signer, txNodes, opts.waitUntil ?? "FINAL");
    try {
      res = await send(signed);
    } catch (e) {
      if (!isNonceUsed(e) || (e as { txHash?: string }).txHash) throw e;
      await (acc as unknown as { nonceManager: { invalidate(pk: unknown): Promise<void> } }).nonceManager.invalidate(signed.transaction.publicKey);
      signed = await withRetry(sign, 8, true);
      res = await send(signed);
    }
  } catch (e) {
    // a refused transaction still has a hash (it's on chain): near-api-js keeps it on the error
    const x = e as { txHash?: string; transactionResult?: { transaction?: { hash?: string }; transaction_outcome?: { id?: string } } };
    const hash = x.txHash || x.transactionResult?.transaction?.hash || x.transactionResult?.transaction_outcome?.id || undefined;
    tell({ ...sent, ...(hash ? { hash } : {}), ok: false, error: (e as Error).message.slice(0, 200) });
    if (hash && !(e as { hash?: string }).hash) Object.assign(e as object, { hash });
    throw e;
  }
  viewCache.clear();
  const outcomes = [res.transaction_outcome, ...(res.receipts_outcome ?? [])];
  const logs: string[] = outcomes.flatMap((o: any) => o.outcome.logs ?? []);
  const failure = outcomes.map((o: any) => o.outcome.status?.Failure).find(Boolean) ?? res.status?.Failure;
  if (failure) {
    const msg = JSON.stringify(failure).match(/Smart contract panicked: ([^"\\]+)/)?.[1] ?? JSON.stringify(failure);
    const e = new Error(msg) as Error & { hash?: string };
    e.hash = res.transaction.hash;
    tell({ ...sent, hash: res.transaction.hash, ok: false, error: msg.slice(0, 200) });
    throw e;
  }
  const events = logs
    .filter((l) => l.startsWith("EVENT_JSON:"))
    .map((l) => JSON.parse(l.slice(11)))
    .flatMap((e: any) => (Array.isArray(e.data) ? e.data : [e.data]).map((d: any) => ({ event: e.event, data: d })));
  let value: any;
  const sv = res.status?.SuccessValue;
  if (sv) {
    try {
      value = JSON.parse(Buffer.from(sv, "base64").toString());
    } catch {
      value = undefined;
    }
  }
  tell({ ...sent, hash: res.transaction.hash, ok: true });
  return { hash: res.transaction.hash, value, events, logs };
}

/** Create a sub-account of `parent` with one full-access key and some NEAR, in one transaction (the
 *  swarm desk). Signed once and resent as the same bytes through gateway errors, like call(). */
export async function createSubAccount(parent: string, newAccount: string, publicKey: string, yocto: bigint): Promise<string> {
  if (!newAccount.endsWith("." + parent)) throw new Error(`${newAccount} is not a sub-account of ${parent}`);
  const acc = account(parent);
  const sign = () => acc.createSignedTransaction({ receiverId: newAccount, actions: [actions.createAccount(), actions.transfer(yocto), actions.addFullAccessKey(PublicKey.fromString(publicKey))] });
  const signed = await withRetry(sign, 8, true);
  const res: any = await sendSigned(signed, parent, txNodes, "FINAL");
  const failure = [res.transaction_outcome, ...(res.receipts_outcome ?? [])].map((o: any) => o.outcome.status?.Failure).find(Boolean) ?? res.status?.Failure;
  if (failure) throw Object.assign(new Error(JSON.stringify(failure).slice(0, 200)), { hash: res.transaction.hash });
  return res.transaction.hash;
}

export const explorer = (hash: string) => `https://${cfg.nearNetwork === "mainnet" ? "" : "testnet."}nearblocks.io/txns/${hash}`;
