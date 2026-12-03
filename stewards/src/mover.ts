// Moving a steward's own money through NEAR Intents (1Click), one source at a time. The guard checks
// every move before anything is sent; a move log keyed by the caller's idempotency key makes sure a move
// that deposited is never deposited again (it is only waited on). Recipients are only the steward's own
// home (EVM) or its own NEAR account; refunds go back to its own address on the source side. Mainnet
// moves go to 1Click. Testnet moves go only to Tidepool (a community-run NEAR Intents testnet), only for
// native ETH, and never above its 0.006 ETH per-swap cap; without that venue nothing moves on testnet.
import type { Address } from "viem";
import { GAS_RESERVE, assetByKey, type Asset, type AssetKey } from "./treasury.js";
import type { Quote, QuoteRequest, QuoteResult } from "./quoter.js";
import type { Timings } from "./timings.js";
import { TIDEPOOL_NATIVE_CAP, type VenueName } from "./venue.js";

export interface Limits {
  maxUsdPerMove: number;
  maxUsdPerDay: number;
  maxCostBps: number;
}
/** First runs: $25 a move, $100 a day, 300 bps; env overrides. Testnet (priced at Tidepool's test
 *  prices): $12 a move, $50 a day, about 0.008 and 0.03 ETH. */
export const limitsFromEnv = (network: "mainnet" | "testnet" = "mainnet"): Limits => ({
  maxUsdPerMove: Number(process.env.STEWARD_MOVE_MAX_USD ?? (network === "mainnet" ? 25 : 12)),
  maxUsdPerDay: Number(process.env.STEWARD_MOVE_DAILY_USD ?? (network === "mainnet" ? 100 : 50)),
  maxCostBps: Number(process.env.STEWARD_MOVE_MAX_BPS ?? 300),
});

export interface Who {
  name: string; // steward name (logs, ledgers)
  home: Address; // its home address on every EVM chain
  near: string; // its NEAR account
}

export interface MoveRequest {
  key: string; // idempotency key: same key, same move
  from: AssetKey;
  via?: "unwrap"; // unwrap WETH → ETH on the source chain first
  to: AssetKey;
  amountOut: bigint;
  budgetMs: number; // how long to wait for delivery
}

export type MoveState = "quoted" | "deposited" | "delivered" | "refunded" | "failed" | "timeout" | "refused";
export interface MoveRecord {
  key: string;
  at: string;
  state: MoveState;
  from: AssetKey;
  to: AssetKey;
  amountIn?: string;
  amountOut: string;
  usd?: number;
  costBps?: number;
  depositAddress?: string;
  depositTx?: string;
  deliveryTxs?: string[];
  note?: string;
  signMs?: number;
  deliverMs?: number;
}

/** The outside world (injected: tests use fakes; moverio.ts wires the chains, MPC and 1Click). */
export interface MoveDeps {
  liveQuote(req: QuoteRequest): Promise<QuoteResult>;
  unwrap(chain: Asset["chain"], units: bigint): Promise<string>;
  sendNative(chain: Asset["chain"], to: Address, units: bigint): Promise<string>;
  sendErc20(chain: Asset["chain"], token: Address, to: Address, units: bigint): Promise<string>;
  sendNep141(contract: string, to: string, units: bigint): Promise<string>;
  submit(depositAddress: string, txHash: string): Promise<void>;
  status(depositAddress: string): Promise<{ status: string; txs: string[] }>;
  held(asset: AssetKey): Promise<bigint>;
  log: { get(key: string): MoveRecord | undefined; put(r: MoveRecord): void; all?(): MoveRecord[] };
  spentTodayUsd(): number;
  addSpentUsd(usd: number): void;
  sleep(ms: number): Promise<void>;
  now(): number;
  network: "mainnet" | "testnet";
  /** Where the moves go: 1Click on mainnet; on testnet Tidepool, or none (nothing moves). */
  venue?: VenueName | null;
}

const NO_TESTNET_VENUE = "NEAR Intents has no official testnet: testnet moves go only through Tidepool (STEWARD_INTENTS_VENUE=tidepool)";
/** The venue a move may use on a network: mainnet only 1Click; testnet only Tidepool. */
const venueOk = (network: "mainnet" | "testnet", venue: VenueName | null | undefined) => (network === "mainnet" ? (venue ?? "1click") === "1click" : venue === "tidepool");

/** Why a move may not be sent (null: allowed). Pure. */
export function guard(req: MoveRequest, q: Quote, who: Who, limits: Limits, spentToday: number, network: "mainnet" | "testnet", held: bigint, venue?: VenueName | null): string | null {
  if (!venueOk(network, venue)) return network === "mainnet" ? "mainnet moves go only through 1Click" : NO_TESTNET_VENUE;
  const from = assetByKey(req.from, network), to = assetByKey(req.to, network);
  if (!from || !to) return `not in the token set: ${!from ? req.from : req.to}`;
  if (network === "testnet") {
    if (from.kind !== "native" || to.kind !== "native") return "testnet moves are native ETH only";
    if (q.amountIn > TIDEPOOL_NATIVE_CAP) return `${q.amountIn} is above Tidepool's 0.006 ETH per-swap cap`;
  }
  if (q.from !== req.from || q.to !== req.to) return "the quote is for another pair";
  if (q.amountOut < req.amountOut) return "the quote delivers less than asked";
  if (q.costBps > limits.maxCostBps) return `costs ${q.costBps.toFixed(0)} bps, above ${limits.maxCostBps}`;
  if (q.amountInUsd > limits.maxUsdPerMove) return `$${q.amountInUsd.toFixed(2)} is above the $${limits.maxUsdPerMove} per-move limit`;
  if (spentToday + q.amountInUsd > limits.maxUsdPerDay) return `$${q.amountInUsd.toFixed(2)} would pass the $${limits.maxUsdPerDay} daily limit ($${spentToday.toFixed(2)} spent today)`;
  if (q.amountIn > held) return `holds ${held}, the move needs ${q.amountIn}`;
  if (from.kind === "native" && held - q.amountIn < GAS_RESERVE[from.chain]) return `would spend the gas reserve on ${from.chain} (keeps ${GAS_RESERVE[from.chain]})`;
  const dep = q.depositAddress ?? "";
  if (from.chain === "near" ? !/^[0-9a-f]{64}$/.test(dep) : !/^0x[0-9a-fA-F]{40}$/.test(dep)) return `unexpected deposit address ${dep.slice(0, 20)}`;
  return null;
}

/** The recipient and refund address 1Click is told: always the steward's own. */
export const ownOn = (a: Asset, who: Who) => (a.chain === "near" ? who.near : who.home);

/** One move: quote live, check, (unwrap,) deposit, wait for delivery. Never deposits twice for one key. */
export async function executeMove(req: MoveRequest, who: Who, deps: MoveDeps, limits: Limits, t?: Timings): Promise<MoveRecord> {
  const from = assetByKey(req.from, deps.network), to = assetByKey(req.to, deps.network);
  const base = { key: req.key, from: req.from, to: req.to, amountOut: req.amountOut.toString() };
  const stamp = () => new Date(deps.now()).toISOString();
  const prior = deps.log.get(req.key);
  if (prior && ["delivered", "refunded", "refused"].includes(prior.state)) return prior;
  let rec: MoveRecord;
  if (prior?.depositTx && prior.depositAddress) {
    rec = prior; // deposited before (a restart, a timeout): wait on it, never send again
  } else if (prior?.state === "quoted" && prior.depositAddress) {
    // stopped between quoting and recording the deposit: a deposit may be on its way. Never guess:
    // a person checks the deposit address before this key is used again.
    const r: MoveRecord = { ...prior, at: stamp(), state: "refused", note: `stopped after quoting: check deposit address ${prior.depositAddress} on ${prior.from} before moving again` };
    deps.log.put(r);
    return r;
  } else {
    if (!venueOk(deps.network, deps.venue)) {
      const r: MoveRecord = { ...base, at: stamp(), state: "refused", note: deps.network === "mainnet" ? "mainnet moves go only through 1Click" : NO_TESTNET_VENUE };
      deps.log.put(r);
      return r;
    }
    if (!from || !to) {
      const r: MoveRecord = { ...base, at: stamp(), state: "refused", note: "not in the token set" };
      deps.log.put(r);
      return r;
    }
    // 1. unwrap first when asked (the ETH has a route, the WETH doesn't)
    if (req.via === "unwrap") {
      const weth = (`${from.chain}:WETH`) as AssetKey;
      const ethNow = await deps.held(req.from);
      const wethHeld = await deps.held(weth);
      // enough for the quote, and the chain's gas reserve left over afterwards
      const want = req.amountOut + (req.amountOut * BigInt(limits.maxCostBps)) / 10_000n + GAS_RESERVE[from.chain];
      const short = want > ethNow ? want - ethNow : 0n;
      if (short > 0n) {
        const t0 = deps.now();
        await deps.unwrap(from.chain, short < wethHeld ? short : wethHeld);
        t?.record(`sign:${from.chain}`, deps.now() - t0);
      }
    }
    // 2. a live quote, checked by the guard
    const qr = await deps.liveQuote({ from, to, amountOut: req.amountOut, recipient: ownOn(to, who), refundTo: ownOn(from, who), live: true });
    if (!qr.ok) {
      const r: MoveRecord = { ...base, at: stamp(), state: "failed", note: qr.why };
      deps.log.put(r);
      return r;
    }
    const q = qr.quote;
    const why = guard(req, q, who, limits, deps.spentTodayUsd(), deps.network, await deps.held(req.from), deps.venue);
    if (why) {
      const r: MoveRecord = { ...base, at: stamp(), state: "refused", amountIn: q.amountIn.toString(), usd: q.amountInUsd, costBps: q.costBps, note: why };
      deps.log.put(r);
      return r;
    }
    rec = { ...base, at: stamp(), state: "quoted", amountIn: q.amountIn.toString(), usd: q.amountInUsd, costBps: q.costBps, depositAddress: q.depositAddress };
    deps.log.put(rec);
    // 3. the deposit: recorded the moment it is sent, so it is never sent again
    const t0 = deps.now();
    const dep = q.depositAddress!;
    const tx = from.kind === "native" ? await deps.sendNative(from.chain, dep as Address, q.amountIn) : from.kind === "erc20" ? await deps.sendErc20(from.chain, from.token as Address, dep as Address, q.amountIn) : await deps.sendNep141(from.token!, dep, q.amountIn);
    rec = { ...rec, state: "deposited", depositTx: tx, signMs: deps.now() - t0 };
    deps.log.put(rec);
    deps.addSpentUsd(q.amountInUsd);
    t?.record(`sign:${from.chain}`, rec.signMs!);
    await deps.submit(dep, tx).catch(() => undefined); // optional: lets 1Click see the deposit sooner
  }
  // 4. wait for delivery (or a refund), within the budget
  const t1 = deps.now();
  const until = t1 + req.budgetMs;
  let last = "PENDING_DEPOSIT";
  while (deps.now() < until) {
    try {
      const s = await deps.status(rec.depositAddress!);
      last = s.status;
      if (s.status === "SUCCESS") {
        rec = { ...rec, state: "delivered", deliveryTxs: s.txs, deliverMs: deps.now() - t1 };
        t?.record(`deliver:${req.from}>${req.to}`, rec.deliverMs!);
        deps.log.put(rec);
        return rec;
      }
      if (s.status === "REFUNDED" || s.status === "FAILED") {
        rec = { ...rec, state: s.status === "REFUNDED" ? "refunded" : "failed", deliveryTxs: s.txs, note: `1Click: ${s.status}` };
        deps.log.put(rec);
        return rec;
      }
    } catch {
      /* a status read failing is not the move failing: keep waiting */
    }
    await deps.sleep(3000);
  }
  rec = { ...rec, state: "timeout", note: `not delivered within ${Math.round(req.budgetMs / 1000)} s (last status ${last}); it will be waited on again, never re-sent` };
  deps.log.put(rec);
  return rec;
}
