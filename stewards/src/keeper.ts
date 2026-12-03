// The keeper: reporter + relayer + public housekeeping, one loop.
//  - reports each position's Aave health (TEMPORARY trusted reporter), or, in a verified market,
//    asks the contract for an OutLayer-verified reading instead (the proof decides, not the keeper)
//  - broadcasts MPC-signed txs stored on the contract, then confirms the position nonce
//  - confirms steward top-ups, settlement repays and buy-backs by reading fork logs itself
//  - closes auctions, expires missed top-ups, advances settlement legs (anyone may)
import { type Address, type Hex, decodeEventLog, keccak256 } from "viem";
import { AAVE_BOOK, cfg, setting } from "./config.js";
import { ARBITRUM_L1_ALLOWANCE, payoutTransferGas } from "./gaslimits.js";
import { tierOf, stateDue, workDue, changed, rescueProofEvery, healthMoved, type Tier } from "./cadence.js";
import { defaultChain, accountDataOn, priceOn, balanceOn, type ChainContext } from "./chain.js";
import { call, txLogs, view, NEAR, TGAS } from "./near.js";
import { accountData, price, pub, poolAbi, balance } from "./fork.js";
import { log, short, fmt } from "./log.js";
import { nowNs, type Position, type Rescue, type Books, type Watch } from "./types.js";
import { marketAssets } from "./market.js";
import { FINAL, RescueCursor, pollDelay } from "./rescues.js";
import { viewReport } from "./near.js";

// Gas for the txs the keeper has signed (payouts, settlement legs, nonce burns). Measured on live
// Sepolia from a fresh account, the costliest is a withdraw to a new payout (~415k): 600k leaves a
// margin, lowered to the market's own cap where that is smaller.
// Ethereum mainnet: a 1 gwei ceiling (about 25× the base fee when measured) keeps the ETH each
// position must hold up front small (gas limit × max fee); the limit is lowered to the market's cap.
// Base and Base Sepolia: the base fee is ~0.005 gwei; a 0.1 gwei ceiling is ~20x that and keeps the
// upfront ETH tiny (400k × 0.1 gwei = 0.00004 ETH). OP-stack chains also charge an L1 data fee from
// the sender's balance on top (~1e-16 ETH measured on Base Sepolia), so positions hold a little more.
// Arbitrum: the base fee is ~0.01–0.02 gwei; the same 0.1 gwei ceiling, and the limit carries the L1
// allowance (Arbitrum counts the L1 posting cost in gas units; gaslimits.ts).
export type GasArgs = { gas_limit: string; max_fee_per_gas: string; max_priority_fee_per_gas: string };
/** The gas profile a keeper signs with on a chain (lowered to the market's cap once read). */
export function gasBaseFor(evm: string, book: string): GasArgs {
  return evm === "base" || evm === "base-sepolia"
    ? { gas_limit: "450000", max_fee_per_gas: "100000000", max_priority_fee_per_gas: "1000000" }
    : evm === "arbitrum" || evm === "arbitrum-sepolia"
    ? { gas_limit: String(450_000n + ARBITRUM_L1_ALLOWANCE), max_fee_per_gas: "100000000", max_priority_fee_per_gas: "0" }
    : evm === "sepolia"
    ? { gas_limit: "600000", max_fee_per_gas: "2000000000", max_priority_fee_per_gas: "100000000" }
    : book === "ethereum" // real Ethereum, and the local copy that rehearses it (same profile, same upfront ETH)
      ? { gas_limit: "400000", max_fee_per_gas: "1000000000", max_priority_fee_per_gas: "10000000" }
      : { gas_limit: "400000", max_fee_per_gas: "20000000000", max_priority_fee_per_gas: "1000000000" };
}

/** Gas a batched settlement's payout transfer is signed with: an ERC-20 transfer (30–50k, more to
 *  an address that never held the token) with margin; on Arbitrum plus the L1 allowance. Its
 *  recipient is charged gas limit x max fee, so both are kept tight. */
export const PAYOUT_TRANSFER_GAS = payoutTransferGas(cfg.chainId);

/** Gas args for a batched payout transfer: twice the current base fee plus the tip (room for the
 *  base fee to rise for a few blocks; the existing fee bump covers a longer climb), never above the
 *  market's fee cap. */
export function payoutGas(baseFee: bigint, tip: bigint, feeCap: bigint | undefined, limit: bigint = PAYOUT_TRANSFER_GAS): { gas_limit: string; max_fee_per_gas: string; max_priority_fee_per_gas: string } {
  let fee = 2n * baseFee + tip;
  if (feeCap !== undefined && fee > feeCap) fee = feeCap;
  const t = tip > fee ? fee : tip;
  return { gas_limit: limit.toString(), max_fee_per_gas: fee.toString(), max_priority_fee_per_gas: t.toString() };
}

/** The next settlement step is a batched payout transfer (the batch withdraw to the position is done). */
export function nextIsPayoutTransfer(legs: { to: string; claim_id: string | null; done: boolean }[] | undefined, positionAddress: string | null | undefined): boolean {
  const first = legs?.[0];
  return !!first && !!positionAddress && first.claim_id === null && first.to.toLowerCase() === positionAddress.toLowerCase() && first.done;
}
const REPORT_EVERY_MS = 60_000; // refresh even when nothing moved (settlement needs ≤ 120 s old)
/** The contract's grace before a missed top-up on a verified market may be expired directly. */
const VERIFIED_EXPIRY_GRACE_NS = 15n * 60n * 1_000_000_000n;
const VERIFY_BUSY_MS = 30_000; // verified reading cadence while an auction or claim is open
// HF comfortably above the trigger: one proof per 30 min (a testnet deployment may slow it down)
const VERIFY_IDLE_MS = proofMinutes("KEEPER_PROOF_IDLE_MIN", 30);
const VERIFY_DEPTH = 3n; // the proof program reads head − 3
// near the trigger but not moving: one proof per 10 min (a parked testnet demo may slow it down);
// a move of 1 bp or a drop under the trigger still brings the 1-minute cadence back
const VERIFY_STILL_MS = proofMinutes("KEEPER_PROOF_STILL_MIN", 10);
// positions this keeper never pays to prove (e.g. a leftover position on a retired contract)
const NO_PROOF = noProofPositions(setting("KEEPER_NO_PROOF_POSITIONS"));
const VERIFY_MIN_GAP_MS = 20_000; // never faster (each run costs NEAR; Sepolia blocks are 12 s)

export class Keeper {
  private positions = new Map<number, Position>();
  private lastReport = new Map<number, { key: string; at: number; block: bigint }>();
  private lastEscrow = new Map<number, string>(); // pid → "link:dai" last proven
  private sent = new Map<string, Hex>(); // `${pid}:${nonce}:${sig}` → fork tx hash
  private undecodable = new Set<string>();
  private logCursor = 0n;
  private payoutOf = new Map<string, string>(); // steward → payout (lowercase)
  private running = false;
  private nextProbe = 0; // first position id not seen yet
  private verifiedMarkets?: Set<number>;
  private lastVerify = new Map<number, number>(); // pid → when a verified read was last requested
  private verifyNow = new Map<number, bigint>(); // pid → block of fresh evidence (a Supply) the proof must reach
  public onEvent?: (e: { event: string; data: any }, hash: string) => void;
  private cursor = new RescueCursor();
  private nextProbeAt = 0; // when to look for new position ids again
  private booksMemo = new Map<number, Promise<Books>>(); // one get_books per position per tick
  /** Per position: when its state was last read, when its work last ran, when it last changed. */
  private readAt = new Map<number, number>();
  private workAt = new Map<number, number>();
  private activeAt = new Map<number, number>();
  /** When each position's last confirmed event happened (its books' last event block, timed on the
   *  EVM chain once), for parking positions nothing has touched for days (testnet only). */
  private lastEventAt = new Map<number, number>();
  private lastEventBlock = new Map<number, number>();
  private readonly parking = cfg.nearNetwork === "testnet" && process.env.KEEPER_PARKING !== "false";
  /** The contract's params, re-read every 10 min (owner changes are rare and logged). */
  private paramsCache?: { at: number; v: Promise<{ trigger_hf_bps: number; buyback_window_ns: string }> };
  /** Per position with an open rescue: the proof cadence its last checks gave, kept 30 s. */
  private rescueCheck = new Map<number, { at: number; ms: number; hf: bigint }>();
  /** This pass's live rescues (read once in housekeep). */
  private tickRescues: Rescue[] = [];

  /** Positions to manage; undefined = all (the long-running keeper). The local-fork demo script scopes it to its own
   *  run, since positions from older runs point at EVM state on forks that no longer exist. */
  public scope?: Set<number>;

  /** The plain health read when each position's last proof was asked for (to skip identical proofs). */
  private provenAt = new Map<number, bigint>();
  /** Proofs in a row the contract refused, per position (for the back-off). */
  private refusals = new Map<number, number>();
  /** Positions whose relay keeps failing: retried on their own back-off. */
  private relayHold = new Map<number, { until: number; n: number }>();
  /** Proof requests sent and not yet answered: when, the verified block before, the request tx. */
  private inflight = new Map<number, { at: number; checkedAt: number; block: number; hash: string }>();

  /** Account that pays for verified reads (any account may; it must be on the OutLayer secret's access list). */
  public verifyPayer: string;

  /** The gas profile this keeper signs with (its chain's, lowered to the market's cap at start). */
  gas: GasArgs;
  private feeCap: bigint | undefined;

  constructor(private who = cfg.reporter, readonly x: ChainContext = defaultChain) {
    this.gas = gasBaseFor(x.evm, x.book);
    this.verifyPayer = process.env.VERIFY_PAYER || who;
  }

  async loadGas() {
    const m = await view<{ gas_limit_cap: string; max_fee_cap: string } | null>("get_market", { market_id: this.x.marketId });
    const base = gasBaseFor(this.x.evm, this.x.book);
    if (m && BigInt(m.gas_limit_cap) < BigInt(base.gas_limit)) this.gas = { ...base, gas_limit: m.gas_limit_cap };
    if (m) this.feeCap = BigInt(m.max_fee_cap);
  }

  /** How often this position is read now (cadence.ts): busy every pass, quiet ones less often. */
  tier(pid: number, now = Date.now()): Tier {
    const p = this.positions.get(pid);
    if (!p) return "busy";
    return tierOf(p, { now, activeAt: this.activeAt.get(pid), inflight: this.inflight.has(pid), evidence: this.verifyNow.has(pid), lastEventAt: this.lastEventAt.get(pid), parking: this.parking });
  }

  private params(): Promise<{ trigger_hf_bps: number; buyback_window_ns: string }> {
    if (!this.paramsCache || Date.now() - this.paramsCache.at > 10 * 60_000) {
      const v = view<{ trigger_hf_bps: number; buyback_window_ns: string }>("get_params");
      this.paramsCache = { at: Date.now(), v };
      v.catch(() => (this.paramsCache = undefined));
    }
    return this.paramsCache.v;
  }

  private books(pid: number): Promise<Books> {
    let b = this.booksMemo.get(pid);
    if (!b) {
      b = view<Books>("get_books", { position_id: pid });
      this.booksMemo.set(pid, b);
      b.catch(() => this.booksMemo.delete(pid));
      if (this.parking) b.then((x) => this.noteLastEvent(pid, x.last_event_block)).catch(() => {});
    }
    return b;
  }

  /** Times a position's last event block on the EVM chain (once per new block; never throws). */
  private async noteLastEvent(pid: number, block: number) {
    if (this.lastEventBlock.get(pid) === block) return;
    this.lastEventBlock.set(pid, block);
    if (!block) return; // never had an event: a new position (a demo starting), never parked
    try {
      const b = await this.x.pub.getBlock({ blockNumber: BigInt(block) });
      this.lastEventAt.set(pid, Number(b.timestamp) * 1000);
    } catch {
      this.lastEventBlock.delete(pid); // try again next time
    }
  }

  private async callR(method: string, args: Record<string, unknown>, gas?: bigint, deposit?: bigint) {
    this.booksMemo.clear(); // our own call may change the books
    const r = await call(this.who, method, args, { ...(gas ? { gas } : {}), ...(deposit ? { deposit } : {}) });
    this.booksMemo.clear();
    for (const e of r.events) this.onEvent?.(e, r.hash);
    return r;
  }

  async payout(steward: string): Promise<string | undefined> {
    if (!this.payoutOf.has(steward)) {
      const p = await view<string | null>("get_evm_payout", { account_id: steward });
      if (p) this.payoutOf.set(steward, p.toLowerCase());
    }
    return this.payoutOf.get(steward);
  }

  async refreshPositions() {
    // Only this chain's market: positions on other markets point at another EVM chain.
    if (this.scope) {
      for (const id of this.scope) {
        const p = await view<Position | null>("get_position", { position_id: id });
        if (p && p.market_id === this.x.marketId) this.positions.set(id, p);
      }
      return;
    }
    // Long-running: re-read this market's known positions, then probe only for new ids
    // (keeps a 24/7 keeper well under public RPC rate limits)
    const now = Date.now();
    for (const id of this.positions.keys()) {
      if (!stateDue(this.tier(id, now), this.readAt.get(id), now)) continue;
      const p = await view<Position | null>("get_position", { position_id: id });
      this.readAt.set(id, now);
      if (!p) continue;
      if (changed(this.positions.get(id), p)) this.activeAt.set(id, now);
      this.positions.set(id, p);
    }
    // new positions appear rarely: probe for them every 30 s, not every tick
    if (Date.now() < this.nextProbeAt) return;
    this.nextProbeAt = Date.now() + 30_000;
    for (let id = this.nextProbe; ; id++) {
      const p = await view<Position | null>("get_position", { position_id: id });
      if (!p) break;
      this.nextProbe = id + 1;
      if (p.market_id === this.x.marketId) {
        this.positions.set(id, p);
        this.readAt.set(id, Date.now());
      }
    }
  }

  async isVerified(pid: number): Promise<boolean> {
    if (!this.verifiedMarkets) {
      const c = await view<{ markets: number[] } | null>("get_verify_config");
      this.verifiedMarkets = new Set(c?.markets ?? []);
    }
    const p = this.positions.get(pid);
    return p !== undefined && this.verifiedMarkets.has(p.market_id);
  }

  /** Verified market: ask the contract to run the pinned proof program on OutLayer. The result
   *  goes straight to the contract's callback; this keeper only pays for the run and can't alter it. */
  async verify(pid: number, force = false, onlyBusy = false): Promise<{ hash: string; note: string } | undefined> {
    const p = this.positions.get(pid);
    if (!p?.evm_address || NO_PROOF.has(pid)) return;
    const last = this.lastVerify.get(pid);
    const evidence = this.verifyNow.get(pid);
    // A proof in flight: OutLayer answers the contract's callback, not us. Check whether the
    // contract's verified block moved; until then (at most 90 s) don't ask again.
    const inflight = this.inflight.get(pid);
    if (inflight) {
      const now = await view<{ last_block: number } | null>("get_verified", { position_id: pid });
      if ((now?.last_block ?? 0) > inflight.block) {
        this.inflight.delete(pid);
        this.refusals.delete(pid);
        if (evidence !== undefined && BigInt(now!.last_block) >= evidence) this.verifyNow.delete(pid);
        const h = (await view<Position>("get_position", { position_id: pid })).health as { hf_wad?: string } | null;
        const hf = h?.hf_wad ? (Number(BigInt(h.hf_wad) / 10n ** 12n) / 1e6).toFixed(4) : "n/a";
        return { hash: inflight.hash, note: `applied: block ${now!.last_block}, HF ${hf} (${Math.round((Date.now() - inflight.at) / 1000)} s)` };
      }
      // the request's own receipts say early if OutLayer failed or the contract refused the proof
      if (Date.now() - inflight.checkedAt >= 10_000) {
        inflight.checkedAt = Date.now();
        const logs = await txLogs(inflight.hash, this.verifyPayer).catch(() => [] as string[]);
        const failed = logs.find((l) => /Execution promise failed/.test(l));
        const refused = logs.find((l) => /verified read (not applied|refused|unreadable|failed)/.test(l));
        if (failed || refused) {
          this.inflight.delete(pid);
          // OutLayer failing is not this position's fault: ask again at once; a contract refusal
          // other than "older than the last event" counts toward the back-off
          if (!failed && refused && !/older than the last event/.test(refused)) this.refusals.set(pid, (this.refusals.get(pid) ?? 0) + 1);
          return { hash: inflight.hash, note: failed ? `OutLayer failed this run (refunded): asking again (${Math.round((Date.now() - inflight.at) / 1000)} s)` : `${refused!.slice(0, 120)}` };
        }
      }
      if (Date.now() - inflight.at < 90_000) return;
      this.inflight.delete(pid);
      this.refusals.set(pid, (this.refusals.get(pid) ?? 0) + 1);
      return { hash: inflight.hash, note: "not applied within 90 s (refused, or OutLayer slow): backing off" };
    }
    // the proof reads head − 3 (re-org margin): wait until the evidence is that deep, then go at once
    const deep = evidence !== undefined && (await this.x.pub.getBlockNumber()) - VERIFY_DEPTH >= evidence;
    if (last !== undefined && Date.now() - last < (deep ? 8_000 : VERIFY_MIN_GAP_MS)) return;
    const busy = p.active_auction !== null || p.open_rescues.length > 0;
    // while another position's auction runs, the keeper's time goes to that rescue
    if (onlyBusy && !busy && evidence === undefined && !force) return;
    // a proof the contract keeps refusing (e.g. "no price" for an emptied position): back off
    const refusals = this.refusals.get(pid) ?? 0;
    if (refusals > 0 && !busy && evidence === undefined && !force && last !== undefined && Date.now() - last < Math.min(30 * 60_000, 60_000 * 2 ** refusals)) return;
    const [v, books] = await Promise.all([view<{ last_block: number } | null>("get_verified", { position_id: pid }), this.books(pid)]);
    const behind = BigInt(books.last_event_block) > BigInt(v?.last_block ?? 0);
    // Idle cadence: a plain (unverified) RPC read is only a TRIGGER for paying for a proof; the
    // contract decides on the proof alone. Near the trigger: every minute while the health moves (or
    // is under the trigger), every 10 min while it sits still (a parked demo position would otherwise
    // pay for an identical proof every minute); comfortable: every 30 min.
    let idleMs = VERIFY_IDLE_MS;
    let hfNow: bigint | undefined;
    // an open rescue: fast proofs only while something can happen (rescueProofEvery); a claim that just
    // waits out its buy-back window is proven every 10 minutes. The checks are plain EVM reads (no NEAR).
    let busyMs = VERIFY_BUSY_MS;
    const checked = this.rescueCheck.get(pid);
    if (busy && p.active_auction === null && checked && Date.now() - checked.at < 30_000) {
      busyMs = checked.ms;
      hfNow = checked.hf;
    } else if (busy && p.active_auction === null) {
      const mine = this.tickRescues.filter((r) => r.position_id === pid);
      const [params, a] = await Promise.all([this.params(), marketAssets(p.market_id, this.x.pub)]);
      const addr = p.evm_address as Address;
      const [d, coll, debt] = await Promise.all([accountDataOn(this.x, addr), balanceOn(this.x, a.collateral, addr), balanceOn(this.x, a.debt, addr)]);
      hfNow = d.hfWad;
      busyMs = rescueProofEvery({
        states: mine.map((r) => r.state),
        deadlinesNs: mine.filter((r) => r.state === "open" && BigInt(r.claims_opened_at || "0") > 0n).map((r) => BigInt(r.claims_opened_at) + BigInt(params.buyback_window_ns)),
        nowNs: nowNs(),
        paymentSeen: coll > 0n || debt > 0n,
        moving: healthMoved(d.hfWad, this.provenAt.get(pid)),
      });
      this.rescueCheck.set(pid, { at: Date.now(), ms: busyMs, hf: d.hfWad });
    }
    if (!busy) {
      const [d, params] = await Promise.all([accountDataOn(this.x, p.evm_address as Address), this.params()]);
      hfNow = d.hfWad;
      // an empty position (closed, or not opened yet) has nothing to prove, except its first reading:
      // the contract checks the size cap against a price reading before it signs the first supply
      if (skipEmptyProof(d.collateralBase, d.debtBase, p.health != null, evidence !== undefined, force)) return;
      const trigger = BigInt(params.trigger_hf_bps) * 10n ** 14n;
      if (d.debtBase > 0n && d.hfWad < (trigger * 105n) / 100n) idleMs = nearTriggerCadence(d.hfWad, this.provenAt.get(pid), trigger);
    }
    const due = last === undefined || Date.now() - last >= (busy ? busyMs : idleMs);
    if (!force && !behind && !due && !deep) return;
    if (evidence !== undefined && !deep && !due) return;
    this.lastVerify.set(pid, Date.now());
    if (hfNow !== undefined) this.provenAt.set(pid, hfNow);
    // The payer must be allowed to use the proof program's OutLayer secret (the keyed RPC)
    // returns once NEAR includes the request (seconds), not when OutLayer's answer lands (30–90 s):
    // the keeper's loop keeps relaying and closing auctions meanwhile
    const r = await call(this.verifyPayer, "request_verified", { position_id: pid }, { gas: 300n * TGAS, deposit: NEAR / 10n, waitUntil: "INCLUDED_FINAL" });
    this.inflight.set(pid, { at: Date.now(), checkedAt: Date.now(), block: v?.last_block ?? 0, hash: r.hash });
    return { hash: r.hash, note: "requested" };
  }

  /** Read Aave health for one position and report it if it changed (or is getting old). */
  async report(pid: number, force = false): Promise<{ hash: string; auction?: number } | undefined> {
    const p = this.positions.get(pid);
    if (!p?.evm_address) return;
    const a = await marketAssets(p.market_id, this.x.pub);
    const [d, pc, pd, block] = await Promise.all([accountDataOn(this.x, p.evm_address as Address), priceOn(this.x, a.collateral), priceOn(this.x, a.debt), this.x.pub.getBlockNumber()]);
    // Report on a real change (HF to 1 bps, price, debt appearing/clearing, collateral to 0.01 %);
    // interest moves the raw values every block and must not trigger a NEAR tx each pass.
    // Otherwise refresh every 60 s while an auction or claim is open (settlement and debt-asset
    // buy-backs need a reading ≤ 120 s old), every 5 min otherwise.
    const key = `${d.hfWad / 10n ** 14n}:${pc}:${d.debtBase === 0n}:${d.collateralBase / 10n ** 6n / 100n}`;
    const busy = p.active_auction !== null || p.open_rescues.length > 0;
    const maxAge = busy ? REPORT_EVERY_MS : 5 * REPORT_EVERY_MS;
    const last = this.lastReport.get(pid);
    // Every decision needs a reading at least as new as the last confirmed event
    const books = await view<Books>("get_books", { position_id: pid });
    const behind = last !== undefined && BigInt(books.last_event_block) > last.block;
    if (!force && !behind && last && last.key === key && Date.now() - last.at < maxAge) return;
    const report = {
      hf_wad: d.hfWad.toString(),
      collateral_base: d.collateralBase.toString(),
      debt_base: d.debtBase.toString(),
      collateral_price_base: pc.toString(),
      debt_price_base: pd.toString(),
      block: Number(block),
    };
    const r = await this.callR("report_health", { position_id: pid, report });
    this.lastReport.set(pid, { key, at: Date.now(), block });
    return { hash: r.hash, auction: r.value as number | undefined };
  }

  /** Relayer: broadcast a stored signed tx, wait for it, confirm the nonce on NEAR. */
  async relay(pid: number): Promise<{ evmTx: Hex; ok: boolean; nearTx: string } | undefined> {
    const pending = await view<Position["pending"]>("get_pending_tx", { position_id: pid });
    if (!pending?.signed_raw) return;
    const raw = (pending.signed_raw.startsWith("0x") ? pending.signed_raw : `0x${pending.signed_raw}`) as Hex;
    const k = `${pid}:${pending.tx.nonce}:${raw.slice(-16)}`; // a replacement has a new signature
    if (this.undecodable.has(k)) return this.recover(pid, pending);
    let hash = this.sent.get(k);
    if (!hash) {
      try {
        hash = await this.x.pub.sendRawTransaction({ serializedTransaction: raw });
      } catch (e) {
        // A node can refuse a send it actually broadcast (an earlier attempt, or a gateway that errs
        // after forwarding): if these exact signed bytes already have a receipt, carry on and confirm
        const mined = await minedAlready(raw, (h) => this.x.pub.getTransactionReceipt({ hash: h }));
        if (mined) {
          this.sent.set(k, mined);
          return this.relay(pid);
        }
        // A sweep asking for more ETH than the address holds after gas can never be mined (more
        // ETH would fix any other tx, not this one): its nonce is burned once nonce_burn_after has
        // passed, and until then it stays on the back-off
        if (unmineableSweep(pending.kind, (e as Error).message)) {
          await this.recover(pid, pending);
          throw e;
        }
        if (!/decode/i.test((e as Error).message)) throw e;
        // Signed by a contract version before the r/s encoding fix: nodes can't decode it
        this.undecodable.add(k);
        log("relayer", `position ${pid} nonce ${pending.tx.nonce}: stored tx can't be decoded; recovering (nonce burn / re-sign)`);
        return this.recover(pid, pending);
      }
      this.sent.set(k, hash);
    }
    let rc;
    try {
      rc = await this.x.pub.waitForTransactionReceipt({ hash });
    } catch (e) {
      // not mined in time: a node may have dropped it (e.g. its fee cap was under the base fee
      // during a gas spike). Forget the send so the next pass broadcasts the same signed bytes again.
      this.sent.delete(k);
      throw e;
    }
    const p = this.positions.get(pid)!;
    // A load-balanced RPC can answer from a node a block behind the receipt: wait until the
    // nonce reflects this tx before confirming it
    let onchain = 0;
    for (let i = 0; i < 10; i++) {
      onchain = await this.x.pub.getTransactionCount({ address: p.evm_address as Address, blockTag: "latest" });
      if (onchain > pending.tx.nonce) break;
      await new Promise((r) => setTimeout(r, 1500));
    }
    const r = await this.callR("confirm_nonce", { position_id: pid, onchain_nonce: onchain, success: rc.status === "success", block: Number(rc.blockNumber) });
    // a borrow or withdraw lowers the health: prove it as soon as it's deep enough, not at the next
    // cadence (it may have just crossed the trigger)
    // (and a later transaction on a position already waiting for a proof moves the evidence forward:
    // a proof older than the position's newest event is refused)
    if (rc.status === "success" && (healthDropping(pending.kind) || this.verifyNow.has(pid)) && (await this.isVerified(pid))) this.verifyNow.set(pid, rc.blockNumber);
    // a proof asked before this transaction will be refused as older than it: don't wait for it
    if (rc.status === "success") this.inflight.delete(pid);
    return { evmTx: hash, ok: rc.status === "success", nearTx: r.hash };
  }

  /** The stuck-tx recovery (nonce burn / re-sign) for a stored tx no node accepts: a settlement leg is re-signed with a 10 % fee
   *  bump (anyone may); a borrower tx is burned once `nonce_burn_after` has passed (anyone may). */
  private async recover(pid: number, pending: NonNullable<Position["pending"]>): Promise<undefined> {
    const kind = JSON.stringify(pending.kind).toLowerCase();
    const gas = (pending.tx as any).gas as { max_fee_per_gas: string; max_priority_fee_per_gas: string };
    try {
      if (kind.includes("settlement") && !pending.replaced) {
        const bump = (x: string) => ((BigInt(x) * 12n) / 10n).toString();
        const c = await this.callR("replace_pending", { position_id: pid, max_fee_per_gas: bump(gas.max_fee_per_gas), max_priority_fee_per_gas: bump(gas.max_priority_fee_per_gas) }, 150n * 1_000_000_000_000n);
        log("relayer", `position ${pid}: settlement leg re-signed ${short(c.hash)}`);
      } else {
        const params = await view<{ nonce_burn_after_ns: string }>("get_params");
        if (nowNs() < BigInt(pending.signed_at) + BigInt(params.nonce_burn_after_ns)) return;
        const c = await this.callR("burn_nonce", { position_id: pid, gas: this.gas }, 150n * 1_000_000_000_000n);
        log("relayer", `position ${pid}: undecodable borrower tx → nonce burned ${short(c.hash)}`);
      }
    } catch (e) {
      log("relayer", `position ${pid} recovery: ${(e as Error).message}`);
    }
    return undefined;
  }

  /** Scan fork logs since the last cursor: steward top-ups and repays (in on-chain order). */
  async scanLogs() {
    // Sepolia: two blocks behind the head, since load-balanced public RPCs can sit a block behind each other
    const head = (await this.x.pub.getBlockNumber()) - (this.x.realChain ? 2n : 0n); // anvil mines only on demand: no lag there
    if (this.logCursor === 0n) this.logCursor = head - 50n;
    if (head <= this.logCursor) return;
    const from = this.logCursor + 1n;
    const positions = [...this.positions.values()].filter((p) => p.evm_address);
    const posAddr = new Set(positions.map((p) => p.evm_address!.toLowerCase()));
    const [, , stewards] = await view<[string, string[], string[], boolean]>("get_roles");
    const stewardOf = new Map<string, string>();
    for (const st of stewards) {
      const pay = await this.payout(st);
      if (pay) stewardOf.set(pay, st);
    }

    const logs = (await this.x.pub.getLogs({ address: this.x.aave.pool, fromBlock: from, toBlock: head }))
      .sort((a, b) => Number(a.blockNumber! - b.blockNumber!) || a.logIndex! - b.logIndex!);
    this.logCursor = head; // only after a successful read: a failed one is retried, never skipped
    // the live rescues are read only if a log concerns one of our positions
    let rescues: Rescue[] = [];
    let haveRescues = false;
    const live = async () => {
      if (!haveRescues) [rescues, haveRescues] = [await this.liveRescues(), true];
      return rescues;
    };
    for (const lg of logs) {
      let ev: any;
      try {
        ev = decodeEventLog({ abi: poolAbi, data: lg.data, topics: lg.topics });
      } catch {
        continue;
      }
      const block = Number(lg.blockNumber);
      if (ev.eventName === "Supply" && posAddr.has(ev.args.onBehalfOf.toLowerCase())) {
        const pos = positions.find((p) => p.evm_address!.toLowerCase() === ev.args.onBehalfOf.toLowerCase())!;
        if (await this.isVerified(pos.id)) {
          if ((await live()).some((r) => r.position_id === pos.id && r.state === "top_up_pending")) {
            log("keeper", `supply onBehalfOf position ${pos.id} seen (block ${block}) → requesting a verified reading to prove it`);
            this.verifyNow.set(pos.id, BigInt(block));
          }
          continue;
        }
        for (const r of (await live()).filter((r) => r.position_id === pos.id && r.state === "top_up_pending")) {
          for (const m of r.members.filter((m) => !m.confirmed)) {
            if ((await this.payout(m.steward)) === ev.args.user.toLowerCase() && BigInt(ev.args.amount) >= BigInt(m.share_units)) {
              const c = await this.callR("confirm_topup", { rescue_id: r.id, steward: m.steward, units: ev.args.amount.toString(), evm_tx: lg.transactionHash, block });
              log("reporter", `top-up by ${m.steward.split(".")[0]} seen (${this.x.evm} ${short(lg.transactionHash!)}, block ${block}) → confirm_topup ${short(c.hash)}`);
              rescues = await this.liveRescues();
            }
          }
        }
      } else if (ev.eventName === "Repay" && posAddr.has(ev.args.user.toLowerCase()) && !posAddr.has(ev.args.repayer.toLowerCase())) {
        const pos = positions.find((p) => p.evm_address!.toLowerCase() === ev.args.user.toLowerCase())!;
        const repayer = ev.args.repayer.toLowerCase();
        const settling = (await live()).find((r) => r.position_id === pos.id && r.state === "settling" && r.settlement && !r.settlement.repay_confirmed);
        // A verified start: the contract confirms the repay from a proof of the scaled debt drop
        if (settling && (await this.isVerified(pos.id)) && (await view<Watch | null>("get_watch", { position_id: pos.id }).catch(() => null))?.settle?.rescue_id === settling.id) {
          log("keeper", `repay on position ${pos.id} seen (block ${block}) → requesting a verified reading to prove the debt drop`);
          this.verifyNow.set(pos.id, BigInt(block));
          continue;
        }
        if (settling && (await this.payout(settling.settlement!.settler)) === repayer && BigInt(ev.args.amount) >= BigInt(settling.settlement!.repay_units)) {
          const c = await this.callR("confirm_settlement_repay", { rescue_id: settling.id, evm_tx: lg.transactionHash, units: ev.args.amount.toString(), block });
          log("reporter", `settlement repay by ${settling.settlement!.settler.split(".")[0]} seen (${this.x.evm} ${short(lg.transactionHash!)}) → confirmed ${short(c.hash)}`);
          rescues = await this.liveRescues();
        } else if (stewardOf.has(repayer) && rescues.some((r) => r.position_id === pos.id && (r.state === "open" || r.state === "settling"))) {
          // A steward repaid without a committed settlement of its own: reimbursed at par later
          const st = stewardOf.get(repayer)!;
          try {
            const c = await this.callR("confirm_stray_repay", { position_id: pos.id, steward: st, units: ev.args.amount.toString(), evm_tx: lg.transactionHash, block });
            log("reporter", `uncommitted repay by ${st.split(".")[0]} (${this.x.evm} ${short(lg.transactionHash!)}) → recorded for reimbursement ${short(c.hash)}`);
          } catch (e) {
            log("reporter", `repay by ${st.split(".")[0]} not recorded: ${(e as Error).message}`);
          }
        }
      }
    }
  }

  /** Buy-back escrow: prove the position address's own collateral and debt balances while a claim is
   *  open (TEMPORARY reporter; verified balance proofs later). Any buy-back they cover commits. */
  async proveEscrow(pid: number) {
    const p = this.positions.get(pid)!;
    if (!p.evm_address || p.open_rescues.length === 0) return;
    if (await this.isVerified(pid)) return; // balances come from the verified reading
    if (p.pending && JSON.stringify(p.pending.kind).toLowerCase().includes("outflow")) return;
    const books = await this.books(pid);
    if (books.outflows.length) return;
    const block = await this.x.pub.getBlockNumber();
    const a = await marketAssets(p.market_id, this.x.pub);
    const [coll, debt] = await Promise.all([balanceOn(this.x, a.collateral, p.evm_address as Address), balanceOn(this.x, a.debt, p.evm_address as Address)]);
    const key = `${coll}:${debt}`;
    if (this.lastEscrow.get(pid) === key || (coll === 0n && debt === 0n && !this.lastEscrow.has(pid))) return;
    try {
      const c = await this.callR("confirm_escrow", { position_id: pid, collateral_units: coll.toString(), debt_units: debt.toString(), block: Number(block) });
      this.lastEscrow.set(pid, key);
      log("reporter", `position ${pid} holds ${fmt(coll, a.cDec)} ${a.cSym} + ${fmt(debt, a.dDec)} ${a.dSym} for buy-back (block ${block}) → confirm_escrow ${short(c.hash)}`);
      await this.report(pid, true); // a DAI buy-back commits on a reading at least this new
    } catch (e) {
      log("reporter", `escrow proof for position ${pid}: ${(e as Error).message}`);
    }
  }

  async liveRescues(): Promise<Rescue[]> {
    const out = await this.cursor.read();
    // only this market's rescues: another market's settlement legs need that chain's gas and RPC
    return out.filter((r) => !FINAL.includes(r.state) && (!this.scope || this.scope.has(r.position_id)) && this.positions.has(r.position_id));
  }

  /** Public housekeeping anyone may do: close auctions, expire missed top-ups, sign settlement legs. */
  async housekeep() {
    const now = nowNs();
    for (const pid of this.due) {
      try {
        const p = this.positions.get(pid)!; // read this tick; the contract refuses a stale pay_next
        const books = await this.books(pid);
        if (books.outflows.length && !p.pending) {
          const o = books.outflows[0];
          // a token transfer (buy-back, refund, reimbursement) is signed with a transfer's gas, not the
          // general limit: the position keeps less ETH aside for it
          const isTransfer = typeof o.action === "object" && "transfer" in o.action;
          const gas = isTransfer ? payoutGas((await this.x.pub.getBlock()).baseFeePerGas ?? 0n, BigInt(this.gas.max_priority_fee_per_gas), this.feeCap, payoutTransferGas(this.x.chainId)) : this.gas;
          const c = await this.callR("pay_next", { position_id: pid, gas }, 150n * 1_000_000_000_000n);
          const a = await marketAssets(p.market_id, this.x.pub);
          const debtSide = JSON.stringify(o.action).includes("debt");
          log("keeper", `position ${pid}: payout signed (${o.purpose}, ${fmt(BigInt(o.amount), debtSide ? a.dDec : a.cDec)} ${debtSide ? a.dSym : a.cSym}${o.action === "withdraw" ? " withdrawn" : ""} → ${short(o.to)}) ${short(c.hash)}`);
        }
      } catch (e) {
        log("keeper", `position ${pid} payout: ${(e as Error).message}`);
      }
    }
    this.tickRescues = await this.liveRescues();
    for (const r of this.tickRescues) {
      try {
        if (r.state === "auction" && now >= BigInt(r.closes_at)) {
          const c = await this.callR("close_auction", { rescue_id: r.id });
          log("keeper", `auction ${r.id} closed ${short(c.hash)}`);
        } else if (r.state === "top_up_pending" && now > BigInt(r.topup_deadline) + ((await this.isVerified(r.position_id)) ? VERIFIED_EXPIRY_GRACE_NS : 0n)) {
          // verified market: the first verified reading from after the deadline decides (the
          // busy proof cadence keeps them coming); a direct expiry is only the outage fallback
          const c = await this.callR("expire_topup", { rescue_id: r.id });
          log("keeper", `top-up deadline missed on rescue ${r.id} → expire_topup ${short(c.hash)}`);
        } else if (r.state === "settling" && r.settlement?.repay_confirmed) {
          const p = await view<Position>("get_position", { position_id: r.position_id });
          if (!p.pending) {
            // a batched payout is charged to its recipient at gas limit x max fee: sign it tight
            const transfer = nextIsPayoutTransfer(r.settlement.legs, p.evm_address);
            const gas = transfer ? payoutGas((await this.x.pub.getBlock()).baseFeePerGas ?? 0n, BigInt(this.gas.max_priority_fee_per_gas), this.feeCap, payoutTransferGas(this.x.chainId)) : this.gas;
            const c = await this.callR("settle_next", { rescue_id: r.id, gas }, 150n * 1_000_000_000_000n);
            log("keeper", `settlement ${transfer ? `payout signed for rescue ${r.id} (gas ${gas.gas_limit} @ ${Number(BigInt(gas.max_fee_per_gas)) / 1e9} gwei max)` : `leg signed for rescue ${r.id}`} (MPC) ${short(c.hash)}`);
          }
        }
      } catch (e) {
        // each leg waits for a reading after the last event; the next pass requests one
        if (!(e as Error).message.includes("predates the last event")) log("keeper", `rescue ${r.id}: ${(e as Error).message}`);
      }
    }
  }

  /** The positions whose work runs this pass (all of them for a scoped demo run). */
  private due = new Set<number>();

  /** One pass of everything. */
  async tick() {
    this.booksMemo.clear();
    await this.refreshPositions();
    const now = Date.now();
    this.due = new Set([...this.positions.keys()].filter((pid) => this.scope !== undefined || workDue(this.tier(pid, now), this.workAt.get(pid), now)));
    for (const pid of this.due) this.workAt.set(pid, now);
    for (const pid of this.positions.keys()) {
      const p = this.positions.get(pid)!;
      if (p.pending?.signed_raw) {
        // one position's trouble (e.g. its address out of gas) must never hold up the others: catch it,
        // retry that position on its own back-off, and say what's wrong once a minute
        const hold = this.relayHold.get(pid);
        if (hold && Date.now() < hold.until) continue;
        try {
          const r = await this.relay(pid);
          this.relayHold.delete(pid);
          if (r) log("relayer", `position ${pid} nonce ${p.pending.tx.nonce}: ${this.x.evm} ${short(r.evmTx)} ${r.ok ? "ok" : "REVERTED"} → confirm_nonce ${short(r.nearTx)}`);
        } catch (e) {
          const msg = (e as Error).message;
          const why = unmineableSweep(p.pending.kind, msg)
            ? "the ETH sweep asks for more than the address holds after gas; its nonce is burned once nonce_burn_after has passed, then sweep a smaller amount"
            : /insufficient funds/i.test(msg) ? "the position's address can't pay the gas: send it Sepolia ETH" : msg.split("\n")[0].slice(0, 140);
          const n = (hold?.n ?? 0) + 1;
          this.relayHold.set(pid, { until: Date.now() + Math.min(60_000, 5_000 * n), n });
          if (n === 1 || n % 12 === 0) log("relayer", `position ${pid} nonce ${p.pending.tx.nonce}: not sent (${why}); retrying, other positions go on`);
        }
      }
    }
    // a log scan that fails (e.g. an RPC a block behind the head) is retried next pass, not fatal
    await this.scanLogs().catch((e) => log("keeper", `log scan skipped this pass (${(e as Error).message.split("\n")[0].slice(0, 120)})`));
    // auctions past their close time are closed before the (slow) proof requests, so a winner's
    // top-up clock isn't held up by unrelated positions' proofs
    await this.housekeep();
    for (const pid of this.due) {
      try {
        await this.proveEscrow(pid);
      } catch (e) {
        log("keeper", `position ${pid}: escrow check skipped this pass (${(e as Error).message.split("\n")[0].slice(0, 120)})`);
      }
    }
    const hot = [...this.positions.values()].some((q) => q.active_auction !== null);
    for (const pid of this.due) {
      // a closed or empty position has nothing to prove or report until it changes (it is then busy)
      if (this.scope === undefined && this.tier(pid) === "closed") continue;
      try {
        if (await this.isVerified(pid)) {
          const v = await this.verify(pid, false, hot);
          if (v) log("verifier", `position ${pid}: verified read ${short(v.hash)} → ${v.note}`);
          continue;
        }
        const r = await this.report(pid);
        if (r) log("reporter", `report_health position ${pid} ${short(r.hash)}${r.auction != null ? ` → auction ${r.auction} opened` : ""}`);
      } catch (e) {
        log("reporter", `report_health position ${pid}: ${(e as Error).message}`);
      }
    }
  }

  async run(intervalMs = 3000) {
    this.running = true;
    await this.loadGas().catch((e) => log("keeper", `market gas cap not read (${(e as Error).message}); using ${this.gas.gas_limit}`));
    // Repeated failures (a throttled RPC) back off up to a minute and recover on their own; the
    // NEAR view count is logged every 10 minutes.
    let failures = 0;
    let statsAt = Date.now();
    while (this.running) {
      try {
        await this.tick();
        failures = 0;
      } catch (e) {
        failures++;
        log("keeper", `tick failed${failures > 1 ? ` (${failures} in a row)` : ""}: ${(e as Error).message}`);
      }
      if (Date.now() - statsAt >= 10 * 60_000) {
        log("keeper", viewReport(Date.now() - statsAt));
        statsAt = Date.now();
      }
      await new Promise((r) => setTimeout(r, pollDelay(intervalMs, failures)));
    }
  }
  stop() {
    this.running = false;
  }
}

/** Near the trigger: a proof every minute while the plain health moves (≥ 1 bp since the last proof)
 *  or sits under the trigger; every 10 min while it stays where the last proof found it. */
/** A proof cadence in minutes from a setting; anything missing or not a positive number keeps the default. */
export function proofMinutes(name: string, defaultMin: number, read: (n: string) => string | undefined = setting): number {
  const v = Number(read(name));
  return (Number.isFinite(v) && v > 0 ? v : defaultMin) * 60_000;
}
/** "12, 14" → {12, 14}; junk is ignored. */
export function noProofPositions(list: string | undefined): Set<number> {
  return new Set((list ?? "").split(",").map((x) => x.trim()).filter((x) => /^\d+$/.test(x)).map(Number));
}

export function nearTriggerCadence(hfNow: bigint, hfAtLastProof: bigint | undefined, triggerWad: bigint): number {
  if (hfNow < triggerWad || hfAtLastProof === undefined) return REPORT_EVERY_MS;
  const diff = hfNow > hfAtLastProof ? hfNow - hfAtLastProof : hfAtLastProof - hfNow;
  return diff >= 10n ** 14n ? REPORT_EVERY_MS : VERIFY_STILL_MS;
}

/** A stored ETH sweep the node refuses because amount + fee exceeds the balance. */
export function unmineableSweep(kind: unknown, message: string): boolean {
  return (kind as { type?: string } | null)?.type === "sweep_eth" && /insufficient funds/i.test(message);
}

/** A borrower action that lowers the health factor (and may cross the trigger). */
/** Whether an empty position (nothing supplied or borrowed on Aave) can skip its proof: only once it
 *  has a reading. A position never read gets one, so its first supply can pass the size cap. */
export function skipEmptyProof(collateralBase: bigint, debtBase: bigint, hasReading: boolean, hasEvidence: boolean, force: boolean): boolean {
  return collateralBase === 0n && debtBase === 0n && hasReading && !hasEvidence && !force;
}

/** The hash of a signed raw tx if a receipt for it exists (these exact bytes were mined), else null. */
export async function minedAlready(raw: Hex, getReceipt: (h: Hex) => Promise<unknown> = (h) => pub.getTransactionReceipt({ hash: h })): Promise<Hex | null> {
  const h = keccak256(raw);
  return (await getReceipt(h).catch(() => null)) ? h : null;
}

export function healthDropping(kind: unknown): boolean {
  const k = kind as { type?: string; action?: string } | null;
  return k?.type === "borrower" && (k.action === "borrow" || k.action === "withdraw");
}

