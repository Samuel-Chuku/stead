// A steward bot: watches auctions, bids by its strategy, tops up when it wins, settles its
// claims when they expire (or early), and takes over stalled settlements.
import { type Address, type Hex } from "viem";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cfg, env, hasEnv, REAL_FUNDS, REPO, setting, stewardAccount, type StewardName } from "./config.js";
import { call, view, viewAt, viewReport, NEAR, TGAS } from "./near.js";
import { wallet, mpcHomeWallet, write, ensureTokens, fundEth, poolAbi, erc20Abi, MAX, pub, price, balance } from "./fork.js";
import { deriveHome, mpcAccount } from "./mpcsign.js";
import { strategies, undercut, payItsWay, rescueGasUsd, gasFloorBps, type AuctionView } from "./strategy.js";
import { deliverViaIntents, sourceCapital, repayPurchase, NATIVE_ETH_ASSET, USDC_ASSET, INTENTS_MAX_USDC, type Delivery } from "./intents.js";
import { parseAbi } from "viem";
import { DEFAULTS, clamp, type RiskSettings } from "./risk.js";
import { marketAssets, units } from "./market.js";
import { FINAL, SharedRescues, pollDelay } from "./rescues.js";
import { Hedger, type Venue } from "./hedge.js";
import { PERP } from "./orderly.js";
import { adjust, aiConfig, aiEnabled, aiWarning, type AiContext } from "./ai.js";
import { log, short, fmt } from "./log.js";
import { defaultChain, onOf, priceOn, balanceOn, type ChainContext } from "./chain.js";
import { collateralNeed, survey, timingsFor, treasuryChainOf, type Survey } from "./treasuryio.js";
import { GAS_RESERVE, describeInventory, heldCoversTopup, type AssetKey } from "./treasury.js";
import { executeMove, limitsFromEnv } from "./mover.js";
import { realMoveDeps } from "./moverio.js";
import { treasuryLiveFor, venueFor } from "./venue.js";
import { appendFileSync, mkdirSync } from "node:fs";
import { nowNs, settlementRepayUnits, type Rescue, type Position, type Params, type Claim, type Watch } from "./types.js";

const TAKEOVER_AFTER_NS = 180n * 1_000_000_000n;
const WETH_ABI = [{ type: "function", name: "deposit", stateMutability: "payable", inputs: [], outputs: [] }] as const;
const TOPUP_MARGIN_NS = 30n * 1_000_000_000n; // a top-up needs this long left to land before the deadline
/** The time of the steward's last logged AI request (logs/ai-<name>.jsonl), or 0. */
function lastAiAsk(name: string): number {
  try {
    const lines = readFileSync(join(REPO, "stewards", "logs", `ai-${name}.jsonl`), "utf8").trim().split("\n");
    return Date.parse(JSON.parse(lines[lines.length - 1]).at) || 0;
  } catch {
    return 0;
  }
}
/** How often a steward may ask the model: every 6 hours unless AI_EVERY_HOURS says otherwise. */
const AI_EVERY_MS = Math.max(1, Number(process.env.AI_EVERY_HOURS ?? 6)) * 3_600_000;
const ROLES: Record<StewardName, string> = {
  swift: "bids first at a fixed spread, whatever the margin",
  patient: "bids late; takes thin margins the others skip, priced for the risk",
  deep: "capital-heavy, low risk: only comfortable margins and sizeable top-ups, low premium, full amount",
  pool: "joins coalitions with a partial amount; same margin filter as deep",
  hedged: "deep's filters; shorts the top-up asset on a testnet perps venue while its claim is open, so it bids without the price-risk premium",
};

/** The test-token faucet (Sepolia) or the fork can mint the debt asset; on Ethereum only the wallet's own balance counts. */
const canSourceDebt = (x: ChainContext) => !!x.aave.faucet || x.evm === "fork";

/** Settlement B's repay as the contract computes it when a settlement starts
 *  (R = (h·D − LT·(C − O)) / (h − LT), clamped to [0, D], in debt units), plus `headroomBps` for
 *  the price and the debt interest moving before the start lands. */
export function expectedRepayUnits(x: { collBase: bigint; debtBase: bigint; owedUnits: bigint; collPriceBase: bigint; debtPriceBase: bigint; collDec: number; debtDec: number; ltBps: bigint; targetBps: bigint }, headroomBps = 200n): bigint {
  const ceil = (a: bigint, b: bigint) => (a + b - 1n) / b;
  if (x.debtPriceBase === 0n) return 0n;
  const owed = ceil(x.owedUnits * x.collPriceBase, 10n ** BigInt(x.collDec));
  let r: bigint;
  if (x.collBase <= owed) r = x.debtBase;
  else {
    const lhs = x.targetBps * x.debtBase, rhs = x.ltBps * (x.collBase - owed);
    r = lhs <= rhs ? 0n : ceil(lhs - rhs, x.targetBps - x.ltBps);
    if (r > x.debtBase) r = x.debtBase;
  }
  const units = ceil(r * 10n ** BigInt(x.debtDec), x.debtPriceBase);
  return units + ceil(units * headroomBps, 10_000n);
}

/** The late buy-back grace after a claim's window, in seconds: STEWARD_SETTLE_GRACE_S, else 30 min
 *  on Ethereum mainnet and none on testnets. A proven buy-back still commits until a settlement
 *  starts, so waiting this long keeps a late payment from the borrower good. */
export function settleGraceS(v: string | undefined, evm: string): number {
  const s = Number(v);
  if (v !== undefined && v !== "" && Number.isFinite(s) && s >= 0) return Math.min(s, 24 * 3600);
  return evm === "ethereum" || evm === "base" || evm === "arbitrum" ? 1800 : 0;
}

/** Whether a claim holder starts the settlement now. Net HF under the early level: at once (the
 *  claims are at risk). Otherwise it waits out the grace, then starts, funded or not: an unfunded
 *  start hands the repay to a funded steward, which takes it over (and the premium) after the
 *  contract's takeover delay. */
export function settleDecision(x: { have: bigint; need: bigint; canSource: boolean; early: boolean; graceLeftS: number }): { go: boolean; why: string } {
  const funded = x.canSource || x.have >= x.need;
  if (x.early) return { go: true, why: funded ? "net HF below the early level, repay funded" : "net HF below the early level: starting unfunded, a funded steward can take over" };
  if (x.graceLeftS > 0) return { go: false, why: "waiting out the late buy-back grace" };
  return { go: true, why: funded ? "grace over, repay funded" : "grace over and the repay isn't funded: starting so a funded steward can take over" };
}

/** Whether to take over a stalled settlement: only with the repay amount in hand (an unfunded
 *  takeover would only stall it again). */
export function takeoverDecision(x: { have: bigint; need: bigint; canSource: boolean }): { go: boolean; why: string } {
  return x.canSource || x.have >= x.need ? { go: true, why: "repay funded" } : { go: false, why: "can't fund the repay" };
}

/** One EVM transaction at a time per home address and chain, across every market a steward serves (two
 *  markets on one chain share the home's nonce), including the background preparation after a bid. */
const writeQueues = new Map<string, Promise<unknown>>();
export function serialWrite<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = writeQueues.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  writeQueues.set(key, next.catch(() => undefined));
  return next;
}

export class Steward {
  readonly account: string;
  readonly evm: ReturnType<typeof wallet>;
  /** "key": a local EVM key signs; "mpc": NEAR MPC signs as this steward's NEAR account (its home address). */
  readonly signer: "key" | "mpc";
  private seen = new Map<number, string>(); // rescue → last decision note (log once)
  private bid = new Set<number>();
  private supplied = new Set<string>();
  private repaid = new Set<number>();
  private approved = new Set<string>();
  /** Rescues whose top-up supply this steward has broadcast (the hedge may follow only these). */
  private toppedUp = new Set<number>();
  /** The hedged strategy's venue side (created on first use, once the market is known). */
  private hedger?: Hedger;
  /** Tests inject a fake venue here. */
  venue?: Venue;
  private running = false;
  public onAction?: (what: string, hash: string) => void;

  /** Positions to act on; undefined = all (long-running bot). The local-fork demo script scopes it to its own run. */
  public scope?: Set<number>;

  /** Real NEAR Intents capital (Ethereum + NEAR mainnet only, WETH collateral): when this steward wins,
   *  its share is bought with USDC on NEAR and delivered as ETH, which it wraps. If delivery isn't
   *  confirmed within `maxWaitMs`, it tops up from its own WETH (it must hold enough anyway). */
  intents?: { maxWaitMs: number };
  /** STEWARD_<NAME>_TOPUP_FROM_ETH=true: on a verified market with Aave's gateway, top up from the
   *  steward's own ETH through the gateway (no WETH held, no wrap): the same transaction an Intents
   *  delivery ends with, so it can be run where Intents has no testnet. */
  readonly topupFromEth: boolean;
  /** The late buy-back grace after a claim's window before this steward settles (seconds). */
  graceS: number;
  /** Every Intents outcome, for the run's evidence (the solver's delivery is not from our addresses). */
  public onIntents?: (d: Delivery) => void;

  /** Risk limit per rescue, in whole collateral tokens (STEWARD_<NAME>_CAPACITY; may be fractional, e.g. 0.5 WBTC).
   *  One number applies to every market; a list such as `WETH:0.016,LINK:40` sets it per collateral token
   *  (a steward serving several markets), and a token missing from the list has no configured limit. */
  capacity?: string;
  capacityUnits?: bigint;
  /** What the strategy reads. Defaults unless a verified model answer changed them. */
  settings: RiskSettings;
  private recent: AiContext["recent"] = [];
  private prices: AiContext["prices"] = [];
  /** When this steward last asked the model, from its own log (so a restart doesn't ask again early). */
  private lastAi = 0;
  private aiBusy = false;

  /** `name` is the strategy. Our four run as `<name>.steadfi.testnet`; anyone else sets
   *  STEWARD_ACCOUNT, STEWARD_EVM_KEY, and optionally STEWARD_CAPACITY (whole collateral tokens) and
   *  STEWARD_SETTINGS (JSON, clamped to the same bounds as every other change). */
  constructor(readonly name: StewardName, readonly x: ChainContext = defaultChain) {
    const N = name.toUpperCase();
    const pick = (specific: string, generic: string) => (hasEnv(specific) ? env(specific) : hasEnv(generic) ? env(generic) : undefined);
    this.account = setting("STEWARD_ACCOUNT") ?? stewardAccount(name);
    // STEWARD_SIGNER=mpc: no EVM key. The steward's own NEAR account signs every EVM transaction
    // through NEAR's MPC network; its wallet is its home address (STEWARD_<NAME>_HOME, re-derived
    // from the MPC contract at start-up and refused if it differs).
    this.signer = pick(`STEWARD_${N}_SIGNER`, "STEWARD_SIGNER") === "mpc" ? "mpc" : "key";
    if (this.signer === "mpc") {
      const home = pick(`STEWARD_${N}_HOME`, "STEWARD_HOME");
      if (!home || !/^0x[0-9a-fA-F]{40}$/.test(home)) throw new Error(`STEWARD_SIGNER=mpc needs STEWARD_${N}_HOME (its home address: the MPC contract's derived_public_key for this NEAR account, path "stead-home")`);
      this.evm = mpcHomeWallet(this.account, home as Address, onOf(this.x));
    } else {
      const key = pick(`STEWARD_${N}_EVM_KEY`, "STEWARD_EVM_KEY");
      if (!key) throw new Error(`missing STEWARD_${N}_EVM_KEY or STEWARD_EVM_KEY in .env`);
      this.evm = wallet(key as Hex, onOf(this.x));
    }
    const cap = pick(`STEWARD_${N}_CAPACITY`, "STEWARD_CAPACITY");
    if (cap) this.capacity = cap; // turned into units once the market's collateral is known
    // real NEAR Intents capital for a winning share (mainnet WETH only): STEWARD_<NAME>_INTENTS_WAIT_S
    // seconds to wait for delivery before topping up from its own WETH
    this.intents = intentsFrom(pick(`STEWARD_${N}_INTENTS_WAIT_S`, "STEWARD_INTENTS_WAIT_S"));
    this.topupFromEth = pick(`STEWARD_${N}_TOPUP_FROM_ETH`, "STEWARD_TOPUP_FROM_ETH") === "true";
    this.graceS = settleGraceS(pick(`STEWARD_${N}_SETTLE_GRACE_S`, "STEWARD_SETTLE_GRACE_S"), this.x.evm);
    this.lastAi = lastAiAsk(name);
    const own = setting("STEWARD_SETTINGS");
    this.settings = own ? clamp(JSON.parse(own), DEFAULTS[name]) : { ...DEFAULTS[name] };
  }

  /** Joins the market on first start: `register_steward` with the storage deposit, paying out to
   *  this bot's EVM wallet. A steward the owner removed keeps settling its claims but never bids. */
  /** A rescue on this steward's market is live (the runner then polls at full speed). */
  get isBusy(): boolean {
    return this.busy;
  }

  async ensureRegistered(): Promise<"steward" | "removed"> {
    if (this.signer === "mpc") {
      const derived = await deriveHome(this.account, mpcAccount(cfg.nearNetwork as "mainnet" | "testnet"));
      if (derived.toLowerCase() !== this.evm.address.toLowerCase()) throw new Error(`home address mismatch: MPC derives ${derived} for ${this.account}, STEWARD_HOME is ${this.evm.address}`);
    }
    const [, , stewards] = await view<[string, string[], string[], boolean]>("get_roles");
    if (stewards.includes(this.account)) {
      const payout = await view<string | null>("get_evm_payout", { account_id: this.account });
      if (!payout) await call(this.account, "set_evm_payout", { address: this.evm.address }, { gas: 10n * TGAS });
      else if (payout.toLowerCase() !== this.evm.address.toLowerCase()) log(this.name, `note: payout on the contract is ${short(payout)}, this wallet is ${short(this.evm.address)}`);
      return "steward";
    }
    const removed = await view<string[]>("get_removed_stewards");
    if (removed.includes(this.account)) {
      log(this.name, `${this.account} was removed by the contract owner: no new bids; open claims still settle`);
      return "removed";
    }
    if (process.env.STEWARD_AUTO_REGISTER === "false") throw new Error(`${this.account} is not a steward; register_steward first`);
    const deposit = BigInt(await view<string>("get_steward_deposit"));
    const c = await call(this.account, "register_steward", { payout: this.evm.address }, { deposit, gas: 10n * TGAS });
    log(this.name, `registered ${this.account} as a steward (deposit ${Number(deposit) / 1e24} NEAR, payout ${short(this.evm.address)}) ${short(c.hash)}`);
    return "steward";
  }

  /** A write from this steward's wallet on its market's chain. */
  private write(address: Address, abi: any, functionName: string, args: unknown[], onSent?: (hash: Hex) => void, value?: bigint): Promise<Hex> {
    return serialWrite(this.writeKey, () => write(this.evm, address, abi, functionName, args, onSent, value, onOf(this.x)));
  }
  private get writeKey(): string {
    return `${this.x.chainId}:${this.evm.address.toLowerCase()}`;
  }

  /** Rescue → the preparation started after this steward's bid (tokens in the wallet, Pool approved). */
  private prep = new Map<number, Promise<void>>();
  /** After a bid on a market topped up with a Pool supply (not Aave's ETH gateway): get the collateral
   *  into the wallet (test tokens, where Aave's faucet exists) and approve the Pool while the auction
   *  runs, so a win is one supply transaction inside the window. Never throws: the top-up redoes any
   *  step that didn't finish. */
  private prepareTopup(rescueId: number, a: { collateral: Address; cSym: string; cDec: number }, unitsWanted: bigint) {
    if (this.prep.has(rescueId)) return;
    const gateway = a.cSym === "WETH" && !!this.x.aave.wethGateway && (this.topupFromEth || intentsCapitalOn(this.x.evm, cfg.nearNetwork, a.cSym, !!this.intents));
    if (gateway) return;
    const job = (async () => {
      if (this.x.aave.faucet) await serialWrite(this.writeKey, () => sourceCapital(this.name, this.evm, a.collateral, a.cSym, unitsWanted, a.cDec, onOf(this.x)));
      await this.approveOnce(a.collateral);
      log(this.name, `auction ${rescueId}: ready to top up (${a.cSym} in the wallet, Pool approved)`);
    })().catch((e) => log(this.name, `auction ${rescueId}: preparing the top-up failed (${(e as Error).message.split("\n")[0]}); the top-up does it if won`));
    this.prep.set(rescueId, job);
  }

  private marketOf = new Map<number, number>();
  private async onMyMarket(pid: number): Promise<boolean> {
    if (!this.marketOf.has(pid)) {
      const p = await view<Position | null>("get_position", { position_id: pid });
      if (!p) return false;
      this.marketOf.set(pid, p.market_id);
    }
    return this.marketOf.get(pid) === this.x.marketId;
  }

  private remember(e: AiContext["recent"][number]) {
    this.recent = [...this.recent.filter((x) => !(x.rescue === e.rescue && x.outcome === e.outcome)), e].slice(-10);
  }

  /** Optional AI risk tuning (NEAR AI Cloud). Runs beside the tick loop, never blocks it. */
  maybeAdjust() {
    if (!aiEnabled() || this.aiBusy || Date.now() - this.lastAi < AI_EVERY_MS) return;
    this.aiBusy = true;
    this.lastAi = Date.now();
    const before = this.settings;
    adjust({ steward: this.name, role: ROLES[this.name], current: before, recent: this.recent, prices: this.prices })
      .then((r) => {
        if (r.ms !== undefined) this.timings.record("ai", r.ms);
        if (!r.verified && !r.applied_unverified) {
          log(this.name, `[ai] not applied (${r.error}): keeping settings · ${r.model} @ ${r.provider}`);
          return;
        }
        if (r.rejected) {
          log(this.name, `[ai] rejected: ${r.rejected}; keeping settings · proposed ${JSON.stringify(r.proposed ?? {})}: "${r.reason ?? ""}"`);
          return;
        }
        this.settings = r.applied;
        const diff = (Object.keys(before) as (keyof RiskSettings)[])
          .filter((k) => before[k] !== r.applied[k])
          .map((k) => `${k} ${before[k]}→${r.applied[k]}`)
          .join(", ");
        const proof = r.verified
          ? `✔ signed by ${short(r.signing_address ?? "")} (${r.model}) ${r.verify_url}`
          : `UNVERIFIED: ${r.provider} signs nothing; applied because AI_REQUIRE_SIGNATURE is off (${r.model})`;
        const ignored = r.dropped?.length ? ` (ignored, changed without being named in the reason: ${r.dropped.join(", ")})` : "";
        log(this.name, `[ai] ${diff || "no change"}${ignored}: "${r.reason ?? ""}" ${proof}`);
      })
      .finally(() => (this.aiBusy = false));
  }

  /** Outbid while the auction is open: re-bid one step below the best, never under the floor, at
   *  most three times, never in the last 5 s. Same amount; the bond is kept (no new deposit). */
  /** The window has passed: anyone may close the auction (the contract checks only the time). The
   *  steward with the lowest bid does it at once, so its top-up clock starts without waiting for the
   *  keeper's next pass; anyone else leaves it (the keeper still closes it if nobody does). */
  private closing = new Set<number>();
  private async closeIfLeading(r: Rescue) {
    const best = [...r.bids].sort((a, b) => a.premium_bps - b.premium_bps || (a.seq ?? 0) - (b.seq ?? 0))[0];
    if (!best || best.steward !== this.account || this.closing.has(r.id)) return;
    this.closing.add(r.id);
    try {
      const c = await call(this.account, "close_auction", { rescue_id: r.id });
      log(this.name, `auction ${r.id}: window passed, closed it (lowest bid) ${short(c.hash)}`);
    } catch (e) {
      // someone closed it first: nothing to do
      if (!/auction not open/.test((e as Error).message)) log(this.name, `auction ${r.id}: close failed (${(e as Error).message.slice(0, 80)})`);
    }
  }

  private async maybeUndercut(r: Rescue) {
    const mine = r.bids.find((b) => b.steward === this.account);
    if (!mine) return;
    const n = this.rebids.get(r.id) ?? 0;
    const u = undercut(this.name, this.account, r.bids, { capBps: r.cap_bps, closesAtNs: BigInt(r.closes_at), nowNs: nowNs() }, this.settings, n);
    if (!u) return;
    // never re-bid below what pays this share's gas
    const floor = this.gasFloor.get(r.id) ?? 0;
    if (u.bps < floor && floor >= mine.premium_bps) return;
    const d = u.bps < floor ? { bps: floor, why: `${u.why}; held at ${floor} bps to cover gas` } : u;
    this.rebids.set(r.id, n + 1);
    this.remember({ rescue: r.id, outcome: "bid", bps: d.bps });
    try {
      const c = await call(this.account, "bid", { rescue_id: r.id, premium_bps: d.bps, amount_units: mine.amount_units }, { deposit: 0n, gas: 30n * TGAS });
      log(this.name, `re-bid on auction ${r.id}: ${d.bps} bps (${d.why}) ${short(c.hash)}`);
    } catch (e) {
      log(this.name, `re-bid on auction ${r.id} refused: ${(e as Error).message.slice(0, 120)}`);
    }
  }

  private note(rid: number, msg: string) {
    if (this.seen.get(rid) !== msg) {
      this.seen.set(rid, msg);
      log(this.name, msg);
    }
  }

  private async approveOnce(token: Address) {
    if (this.approved.has(token)) return;
    const a = (await this.x.pub.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [this.evm.address, this.x.aave.pool] })) as bigint;
    if (a < MAX / 2n) await this.write(token, erc20Abi, "approve", [this.x.aave.pool, MAX]);
    this.approved.add(token);
  }

  /** Test tokens from Aave's faucet (and, on the fork, gas), plus Pool approvals up front so a
   *  won top-up is a single supply tx inside the deadline. */
  async fund() {
    await fundEth(this.evm.address);
    const a = await marketAssets(this.x.marketId, this.x.pub);
    // test tokens only where they exist (Sepolia's faucet, or a local copy); on mainnet the wallet is
    // funded by hand and this only sets the Pool approvals
    if (this.x.aave.faucet || !this.x.realChain) {
      // about $60,000 of collateral at the oracle price, and 20,000 of the debt asset
      const px = await priceOn(this.x, a.collateral);
      await ensureTokens(this.evm, a.collateral, (60_000n * 10n ** 8n * 10n ** BigInt(a.cDec)) / px, onOf(this.x));
      await ensureTokens(this.evm, a.debt, units(20_000, a.dDec), onOf(this.x));
    }
    await this.approveOnce(a.collateral);
    await this.approveOnce(a.debt);
  }

  /** True after a tick that saw a live rescue on this steward's market (poll at full speed). */
  busy = false;
  /** STEWARD_RESCUE_FEED: the live feed's address; its shared rescue list is used while fresh. */
  private rescues = new SharedRescues(cfg.contract, setting("STEWARD_RESCUE_FEED") || undefined);

  async tick() {
    const params = await view<Params>("get_params");
    const rescues = await this.rescues.read();
    this.busy = false;
    const mine = rescues.filter((r) => !this.scope || this.scope.has(r.position_id));
    for (const r of mine) {
      if (!FINAL.includes(r.state) && (await this.onMyMarket(r.position_id))) this.busy = true;
      // only rescues on this chain's market: other positions live on another EVM chain
      if (!["bought_back", "settled", "failed"].includes(r.state) && !(await this.onMyMarket(r.position_id))) continue;
      try {
        if (r.state === "auction") await this.onAuction(r, params);
        else if (r.state === "top_up_pending") await this.onTopUp(r);
        else if (r.state === "open") await this.onOpen(r, params);
        else if (r.state === "settling") await this.onSettling(r);
      } catch (e) {
        this.note(r.id, `rescue ${r.id}: ${(e as Error).message}`);
      }
    }
    // after every rescue action of this tick: the top-up always comes before the hedge
    if (this.name === "hedged") await this.syncHedge(mine);
  }

  private async hedge(): Promise<Hedger> {
    if (!this.hedger) {
      const a = await marketAssets(this.x.marketId, this.x.pub);
      const symbol = PERP[a.cSym];
      if (!symbol) throw new Error(`no perp for ${a.cSym} on the venue`);
      this.hedger = new Hedger(this.name, symbol, a.cSym, this.venue);
    }
    return this.hedger;
  }

  /** The units this steward is still owed, from the contract alone (base units of the collateral):
   *  its share once its supply is broadcast; then each open claim's share minus the settlement
   *  legs already paid to it. Every exit (buy-back, settlement, forfeit, failed or refunded top-up,
   *  takeover) drops it to 0 by itself. */
  async hedgeTarget(rescues: Rescue[]): Promise<bigint> {
    let owed = 0n;
    for (const r of rescues) {
      if (FINAL.includes(r.state) || !(await this.onMyMarket(r.position_id))) continue;
      const m = r.members.find((x) => x.steward === this.account);
      if (!m) continue;
      if (r.state === "top_up_pending") {
        if (this.toppedUp.has(r.id)) owed += BigInt(m.share_units);
        continue;
      }
      if ((r.state !== "open" && r.state !== "settling") || !m.claim_id) continue;
      const claim = await view<Claim>("get_claim", { token_id: m.claim_id });
      if (claim.status !== "open" || claim.owner !== this.account) continue;
      const paid = (r.settlement?.legs ?? [])
        .filter((l) => l.claim_id === m.claim_id && l.done && l.amount !== "max")
        .reduce((x, l) => x + BigInt((l.amount as { exact: string }).exact), 0n);
      const left = BigInt(m.share_units) - paid;
      if (left > 0n) owed += left;
    }
    return owed;
  }

  private async syncHedge(rescues: Rescue[]) {
    try {
      const owed = await this.hedgeTarget(rescues);
      const a = await marketAssets(this.x.marketId, this.x.pub);
      const live = rescues.filter((r) => !FINAL.includes(r.state) && r.members.some((x) => x.steward === this.account)).map((r) => r.id);
      await (await this.hedge()).reconcile(Number(owed) / 10 ** a.cDec, `rescues [${live.join(",")}] owed ${fmt(owed, a.cDec)} ${a.cSym}`);
    } catch (e) {
      log(this.name, `unhedged: ${(e as Error).message} (retrying next tick; the top-up is unaffected)`);
    }
  }

  /** Re-bids made per auction (undercutting stewards only). */
  private rebids = new Map<number, number>();
  /** The lowest premium per auction that pays this steward's gas (re-bids never go under it). */
  private gasFloor = new Map<number, number>();

  /** What winning would cost in gas, in USD. Ethereum mainnet with WETH collateral only: test gas
   *  has no value. The collateral price is the ETH price there; NEAR's price is STEWARD_NEAR_USD
   *  (an estimate, default $3: the NEAR side is cents). */
  private async gasIfWon(collateralUsd: number): Promise<number | undefined> {
    const a = await marketAssets(this.x.marketId, this.x.pub);
    if (!this.x.realFunds || a.cSym !== "WETH") return undefined;
    const allowance = (await this.x.pub.readContract({ address: a.collateral, abi: erc20Abi, functionName: "allowance", args: [this.evm.address, this.x.aave.pool] })) as bigint;
    return rescueGasUsd({ gasPriceWei: await this.x.pub.getGasPrice(), ethUsd: collateralUsd, needsApprove: allowance < MAX / 2n, nearUsd: Number(process.env.STEWARD_NEAR_USD ?? 3) });
  }

  private async onAuction(r: Rescue, params: Params) {
    if (this.bid.has(r.id) || r.bids.some((b) => b.steward === this.account)) {
      if (nowNs() >= BigInt(r.closes_at)) return this.closeIfLeading(r);
      return this.maybeUndercut(r);
    }
    const [nh, pos, market] = await Promise.all([
      view<[string, string, string] | null>("get_net_health", { position_id: r.position_id }),
      view<Position>("get_position", { position_id: r.position_id }),
      view<{ lt_bps: number }>("get_market", { market_id: this.x.marketId }),
    ]);
    if (!nh || !pos.health) return;
    if (!this.surveyed.has(r.id)) {
      this.surveyed.add(r.id);
      void this.treasurySurvey(r, params).catch((e) => log(this.name, `treasury (dry): auction ${r.id}: ${(e as Error).message.split("\n")[0].slice(0, 120)}`));
    }
    const px = Number(BigInt(pos.health.collateral_price_base)) / 1e8;
    if (this.prices.at(-1)?.collateralUsd !== px) this.prices = [...this.prices, { at: new Date().toISOString(), collateralUsd: px }].slice(-20);
    const a: AuctionView = {
      capBps: r.cap_bps,
      topupUnits: BigInt(r.topup_units),
      topupBase: BigInt(r.topup_base),
      openedAtNs: BigInt(r.opened_at),
      closesAtNs: BigInt(r.closes_at),
      nowNs: nowNs(),
      netHf: Number(BigInt(nh[1]) / 10n ** 12n) / 1e6,
      ltBps: market.lt_bps,
      debtBase: BigInt(pos.health.debt_base),
      earlyHf: params.early_settle_hf_bps / 10_000,
      // never bid more than can actually be supplied: on Ethereum and Base (and Base Sepolia, which has
      // no test-token faucet), a steward not opted in to NEAR Intents can only top up from the
      // collateral its own wallet already holds
      capacityUnits: this.treasuryLive
        ? (await this.surveyFor(r, params)).capacity
        : bidCapacity(
        this.capacityUnits ??
          (await marketAssets(this.x.marketId, this.x.pub).then((m) => {
            const c = capacityFor(this.capacity, m.cSym);
            return c === undefined ? undefined : units(c, m.cDec);
          })),
        (this.x.realFunds || this.x.evm === "base-sepolia" || this.x.evm === "arbitrum-sepolia") && !this.intents
          ? this.topupFromEth
            ? ((e) => (e > 2_000_000_000_000_000n ? e - 2_000_000_000_000_000n : 0n))(await this.x.pub.getBalance({ address: this.evm.address })) // its ETH, less 0.002 for gas
            : await balanceOn(this.x, (await marketAssets(this.x.marketId, this.x.pub)).collateral, this.evm.address)
          : undefined,
      ),
      decimals: (await marketAssets(this.x.marketId, this.x.pub)).cDec,
    };
    if (this.name === "hedged") {
      const units = a.capacityUnits !== undefined && a.capacityUnits < a.topupUnits ? a.capacityUnits : a.topupUnits;
      a.hedge = await (await this.hedge()).quote(Number(units) / 10 ** (a.decimals ?? 18));
    }
    if (a.nowNs >= a.closesAtNs) return;
    a.gasUsd = await this.gasIfWon(px);
    const d = payItsWay(strategies[this.name](a, this.settings), a);
    if (d.bid && a.gasUsd !== undefined) this.gasFloor.set(r.id, gasFloorBps(a, d.amountUnits, a.gasUsd));
    if (!d.bid) {
      this.note(r.id, `auction ${r.id}: ${d.why}`);
      if (!d.wait) this.remember({ rescue: r.id, outcome: `skipped: ${d.why}` });
      return;
    }
    if (d.amountUnits <= 0n) {
      this.note(r.id, `auction ${r.id}: skips: no collateral in the wallet to top up with`);
      return;
    }
    this.remember({ rescue: r.id, outcome: "bid", bps: d.bps });
    this.bid.add(r.id);
    const c = await call(this.account, "bid", { rescue_id: r.id, premium_bps: d.bps, amount_units: d.amountUnits.toString() }, { deposit: BigInt(params.bid_bond), gas: 30n * TGAS });
    const ma = await marketAssets(this.x.marketId, this.x.pub);
    log(this.name, `bid on auction ${r.id}: ${d.bps} bps for ${fmt(d.amountUnits, ma.cDec)} ${ma.cSym} (${d.why}) ${short(c.hash)}`);
    this.onAction?.(`bid ${d.bps} bps`, c.hash);
    this.prepareTopup(r.id, ma, d.amountUnits);
  }

  /** Buy the share through NEAR Intents and wrap it; any outcome but a confirmed delivery falls back to
   *  the WETH already held. Time left for the top-up itself is protected: at least 45 s. */
  /** How long this steward's steps really take (AI, signing per chain, deliveries): its time model. */
  private _timings?: ReturnType<typeof timingsFor>;
  get timings() {
    return (this._timings ??= timingsFor(this.name));
  }
  private surveyed = new Set<number>();

  /** Read and quote only (STEWARD_TREASURY=dry, the default; "off" skips it): for an auction it sees, what
   *  it holds on every chain, how it would bring its share to this market's chain and how long that would
   *  take (its AI call included), and how much it could bring in time. Logged; nothing moves; bidding
   *  never waits for it. */
  /** STEWARD_TREASURY=live (mainnet, real funds only): bids count everything the steward can bring in
   *  time from any chain; a won top-up and a settlement repay first bring the funds to the market's chain
   *  through NEAR Intents (the mover: own recipients, limits, never sent twice). */
  get treasuryLive(): boolean {
    return treasuryLiveFor(process.env.STEWARD_TREASURY, this.network, this.x.realFunds, setting("STEWARD_INTENTS_VENUE"));
  }
  private get network(): "mainnet" | "testnet" {
    return cfg.nearNetwork === "mainnet" ? "mainnet" : "testnet";
  }
  private surveys = new Map<number, { at: number; s: Survey }>();
  /** The rescue's collateral need priced against the whole treasury (cached 30 s per rescue). */
  private async surveyFor(r: Rescue, params: Params): Promise<Survey> {
    const hit = this.surveys.get(r.id);
    if (hit && Date.now() - hit.at < 30_000) return hit.s;
    const chain = treasuryChainOf(this.x.evm);
    const a = await marketAssets(this.x.marketId, this.x.pub);
    const network = cfg.nearNetwork === "mainnet" ? "mainnet" : "testnet";
    const capUnits = this.capacityUnits ?? (await marketAssets(this.x.marketId, this.x.pub).then((m) => { const c = capacityFor(this.capacity, m.cSym); return c === undefined ? undefined : units(c, m.cDec); }));
    const top = BigInt(r.topup_units);
    const share = capUnits !== undefined && capUnits < top ? capUnits : top;
    const need = chain ? collateralNeed(chain, a.cSym, share, Number(BigInt(params.topup_deadline_ns) / 1_000_000n), network) : null;
    if (!chain || !need) throw new Error(`${a.cSym} on ${this.x.evm} is not something the treasury moves`);
    const s = await survey({ home: this.evm.address, near: this.account }, need, network, this.timings, aiEnabled() && process.env.STEWARD_AI_PER_AUCTION === "true", capUnits, undefined, venueFor(network) ?? undefined);
    this.surveys.set(r.id, { at: Date.now(), s });
    return s;
  }

  /** Bring `units` of one of `accept` to the market's chain before `deadlineMs`, from wherever the
   *  steward holds money (the planner's best plan; two sources move in parallel). Already there: nothing
   *  moves. A move not delivered in time throws (nothing is re-sent; the next tick waits on it again). */
  private async bringFunds(what: "topup" | "repay", rescueId: number, accept: AssetKey[], units: bigint, deadlineMs: number): Promise<void> {
    const chain = accept[0].split(":")[0] as keyof typeof GAS_RESERVE;
    const who = { name: this.name, home: this.evm.address, near: this.account };
    const s = await survey(who, { accept, units, timeLeftMs: deadlineMs - Date.now() }, this.network, this.timings, false, undefined, undefined, venueFor(this.network) ?? undefined);
    const best = s.plans[0];
    if (best.kind === "have" && best.feasible) return;
    if (!best.feasible) throw new Error(`can't bring ${units} ${accept[0]} in time: ${best.why}`);
    const moves = best.steps.filter((x): x is Extract<typeof x, { do: "move" }> => x.do === "move");
    if (!moves.length) throw new Error(`plan "${best.why}" needs a ${best.kind} step on ${chain} that the top-up doesn't do yet`);
    // a home with no coin on the target chain buys its gas reserve with the first move
    const nativeKey = `${chain}:ETH` as AssetKey;
    const nativeHeld = s.inventory.units[nativeKey] ?? 0n;
    const gap = accept[0] === nativeKey && nativeHeld < GAS_RESERVE[chain] ? GAS_RESERVE[chain] - nativeHeld : 0n;
    const budgetMs = deadlineMs - Date.now() - 45_000 - this.timings.p90(`sign:${chain}`);
    log(this.name, `treasury: ${what} for rescue ${rescueId}: ${best.why} · bringing ${moves.map((m) => `${m.amountOut} from ${m.from}${m.via ? " (unwrap first)" : ""}`).join(" + ")}${gap ? ` + ${gap} for gas on ${chain}` : ""} · ${Math.round(budgetMs / 1000)} s to deliver`);
    const deps = realMoveDeps(who);
    const results = await Promise.all(
      moves.map((m, i) =>
        executeMove({ key: `rescue-${rescueId}:${what}:${m.from}${m.via ? "+unwrap" : ""}`, from: m.from, via: m.via, to: m.to, amountOut: m.amountOut + (i === 0 ? gap : 0n), budgetMs }, who, deps, limitsFromEnv(this.network), this.timings),
      ),
    );
    for (const r of results) log(this.name, `treasury: ${what} for rescue ${rescueId}: ${r.from} → ${r.to} ${r.state}${r.depositTx ? ` · deposit ${short(r.depositTx)}` : ""}${r.deliveryTxs?.length ? ` · delivered ${r.deliveryTxs.map((h) => short(h)).join(" ")}` : ""}${r.signMs ? ` · signed ${Math.round(r.signMs / 1000)} s` : ""}${r.deliverMs ? ` · delivery ${Math.round(r.deliverMs / 1000)} s` : ""}${r.note ? ` · ${r.note}` : ""}`);
    const bad = results.filter((r) => r.state !== "delivered");
    if (bad.length) throw new Error(`${what} funds not delivered: ${bad.map((r) => `${r.from} ${r.state}`).join(", ")}`);
  }

  private async treasurySurvey(r: Rescue, params: Params) {
    if ((process.env.STEWARD_TREASURY ?? "dry") === "off") return;
    const chain = treasuryChainOf(this.x.evm);
    if (!chain) return;
    const a = await marketAssets(this.x.marketId, this.x.pub);
    const network = cfg.nearNetwork === "mainnet" ? "mainnet" : "testnet";
    const capUnits = this.capacityUnits ?? (await marketAssets(this.x.marketId, this.x.pub).then((m) => { const c = capacityFor(this.capacity, m.cSym); return c === undefined ? undefined : units(c, m.cDec); }));
    const top = BigInt(r.topup_units);
    const share = capUnits !== undefined && capUnits < top ? capUnits : top;
    const windowMs = Number(BigInt(params.topup_deadline_ns) / 1_000_000n);
    const need = collateralNeed(chain, a.cSym, share, windowMs, network);
    if (!need) return log(this.name, `treasury (dry): auction ${r.id}: ${a.cSym} is not a token the treasury moves`);
    const s = await survey({ home: this.evm.address, near: this.account }, need, network, this.timings, aiEnabled() && process.env.STEWARD_AI_PER_AUCTION === "true", capUnits);
    const best = s.plans[0];
    const f = (u: bigint) => fmt(u, a.cDec, 6);
    const ai = s.time.aiReserve ? `AI reserve ${(s.time.aiReserve / 1000).toFixed(1)} s (p90 of ${this.timings.count("ai")} calls, fallback: this plan)` : "AI not asked per auction";
    log(this.name, `treasury (dry): auction ${r.id} on ${chain}: share ${f(share)} ${a.cSym} · holds ${describeInventory(s.inventory, network)} · ${best.feasible ? "would" : "can't"} ${best.why} · could bring ${f(s.capacity)} in the ${windowMs / 1000} s window · ${ai}${network === "testnet" ? " · testnet: routes priced on mainnet, nothing would move" : ""}${s.noRoute.length ? ` · no route: ${s.noRoute.join("; ").slice(0, 160)}` : ""}`);
    try {
      mkdirSync(join(REPO, "stewards", "logs"), { recursive: true });
      appendFileSync(join(REPO, "stewards", "logs", `treasury-${this.name}.jsonl`), JSON.stringify({ at: new Date().toISOString(), rescue: r.id, chain, share: share.toString(), capacity: s.capacity.toString(), plans: s.plans.slice(0, 3), noRoute: s.noRoute, aiReserveMs: s.time.aiReserve }, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) + "\n");
    } catch {
      /* logging must never stop the steward */
    }
  }

  /** Rescue → when this steward last tried to buy its repay through NEAR Intents (one try per 10 min). */
  private repayBuys = new Map<number, number>();

  /** Before committing to a settlement (start or takeover), a mainnet steward opted in to NEAR Intents
   *  that is short of the repay buys the shortfall as USDC on this chain with its USDC on NEAR, plus the
   *  gas for the repay if its home has none. It commits only after the USDC is in hand: a failed or slow
   *  purchase leaves the decision exactly as before. Unused USDC stays at the home for the next one. */
  private async buyRepay(rescueId: number, debtToken: Address, need: bigint): Promise<void> {
    // mainnet only: Tidepool's test USDC is not Aave's, so a testnet repay can't be bought
    if (this.treasuryLive && this.network === "mainnet") {
      const chain = treasuryChainOf(this.x.evm);
      const have = await balanceOn(this.x, debtToken, this.evm.address);
      const last = this.repayBuys.get(rescueId);
      if (!chain || have >= need || (last !== undefined && Date.now() - last < 10 * 60_000)) return;
      this.repayBuys.set(rescueId, Date.now());
      const margin = (need - have) / 100n > 10_000n ? (need - have) / 100n : 10_000n;
      await this.bringFunds("repay", rescueId, [`${chain}:USDC` as AssetKey], need + margin, Date.now() + 5 * 60_000).catch((e) => log(this.name, `treasury: repay for rescue ${rescueId}: ${(e as Error).message}`));
      return;
    }
    if (!this.intents) return;
    const last = this.repayBuys.get(rescueId);
    if (last !== undefined && Date.now() - last < 10 * 60_000) return;
    const have = await balanceOn(this.x, debtToken, this.evm.address);
    const plan = repayPurchase({ have, need, debtToken, chainId: this.x.chainId, nearNetwork: cfg.nearNetwork, optedIn: true, maxUsdc: INTENTS_MAX_USDC });
    if (!("buy" in plan)) {
      if (have < need) this.note(rescueId, `settlement ${rescueId}: repay short and not bought through NEAR Intents: ${plan.why}`);
      return;
    }
    this.repayBuys.set(rescueId, Date.now());
    const deps = {
      fetch,
      nearView: <T,>(c: string, m: string, args: Record<string, unknown>) => viewAt<T>(c, m, args),
      nearCall: async (c: string, m: string, args: Record<string, unknown>, deposit: bigint) => (await call(this.account, m, args, { contract: c, deposit, gas: 30n * TGAS })).hash,
      sleep: (ms: number) => new Promise<void>((ok) => setTimeout(ok, ms)),
      now: () => Date.now(),
    };
    const budget = this.intents.maxWaitMs;
    const gas = intentsBuyAmount(0n, await this.x.pub.getBalance({ address: this.evm.address }), this.x.evm);
    if (gas > 0n && NATIVE_ETH_ASSET[this.x.chainId]) {
      log(this.name, `settlement ${rescueId}: buying ${fmt(gas, 18, 6)} ETH on ${this.x.evm} for the repay's gas through NEAR Intents (real, mainnet)`);
      const g = await deliverViaIntents(deps, gas, this.evm.address, this.account, budget, NATIVE_ETH_ASSET[this.x.chainId]);
      this.onIntents?.(g);
      log(this.name, `settlement ${rescueId}: gas via NEAR Intents ${g.status.toLowerCase()}: ${g.note}`);
    }
    log(this.name, `settlement ${rescueId}: short ${fmt(need - have, 6)} USDC of the repay; buying ${fmt(plan.buy, 6)} USDC on ${this.x.evm} with USDC on NEAR through NEAR Intents (real, mainnet), waiting up to ${Math.round(budget / 1000)} s`);
    const d = await deliverViaIntents(deps, plan.buy, this.evm.address, this.account, budget, USDC_ASSET[this.x.chainId].id);
    this.onIntents?.(d);
    const q = d.quote ? ` (${Number(d.quote.amountIn) / 1e6} USDC on NEAR, ${d.quote.costBps.toFixed(0)} bps)` : "";
    log(this.name, `settlement ${rescueId}: repay via NEAR Intents ${d.status.toLowerCase()}: ${d.note}${q}${d.deliveryTxs.length ? ` ${d.deliveryTxs.map((h) => short(h)).join(" ")}` : ""}`);
  }

  private async capitalViaIntents(weth: Address, share: bigint, r: Rescue, opts: { wrap: boolean } = { wrap: true }): Promise<boolean> {
    const leftMs = Number((BigInt(r.topup_deadline) - nowNs()) / 1_000_000n) - 45_000;
    const budget = Math.min(this.intents!.maxWaitMs, leftMs);
    if (budget < 15_000) {
      log(this.name, `capital: too little time left for NEAR Intents (${Math.round(leftMs / 1000)} s): own WETH`);
      return false;
    }
    const dest = NATIVE_ETH_ASSET[this.x.chainId];
    if (!dest) {
      log(this.name, `capital: NEAR Intents has no ETH route to chain ${this.x.chainId}: own WETH`);
      return false;
    }
    // a home with no ETH can't pay the gas of the top-up it is buying for: buy a small reserve with it
    const buy = intentsBuyAmount(share, await this.x.pub.getBalance({ address: this.evm.address }), this.x.evm);
    log(this.name, `capital: buying ${fmt(buy, 18, 6)} ETH on ${this.x.evm} with USDC on NEAR through NEAR Intents (real, mainnet)${buy > share ? ` (${fmt(share, 18, 6)} share + gas)` : ""}, waiting up to ${Math.round(budget / 1000)} s`);
    const d = await deliverViaIntents(
      {
        fetch,
        nearView: (c, m, a) => viewAt(c, m, a),
        nearCall: async (c, m, a, deposit) => (await call(this.account, m, a, { contract: c, deposit, gas: 30n * TGAS })).hash,
        sleep: (ms) => new Promise((ok) => setTimeout(ok, ms)),
        now: () => Date.now(),
      },
      buy,
      this.evm.address,
      this.account,
      budget,
      dest,
    );
    this.onIntents?.(d);
    const q = d.quote ? ` (${Number(d.quote.amountIn) / 1e6} USDC quoted, ${d.quote.costBps.toFixed(0)} bps, ~${d.quote.seconds} s)` : "";
    if (d.status !== "SUCCESS") {
      log(this.name, `capital: NEAR Intents ${d.status.toLowerCase()}: ${d.note}${q}; topping up from its own WETH`);
      return false;
    }
    log(this.name, `capital: NEAR Intents delivered ${fmt(buy, 18, 6)} ETH${q}: ${d.deliveryTxs.map((h) => short(h)).join(" ")}`);
    const eth = await this.x.pub.getBalance({ address: this.evm.address });
    if (eth < share) {
      log(this.name, `capital: delivered ETH not visible yet (${fmt(eth, 18, 6)}): own WETH`);
      return false;
    }
    if (!opts.wrap) return true; // supplied as ETH through Aave's gateway by the caller
    const h = await this.evm.writeContract({ address: weth, abi: WETH_ABI, functionName: "deposit", args: [], value: share, account: this.evm.account!, chain: this.evm.chain } as any);
    const rc = await this.x.pub.waitForTransactionReceipt({ hash: h });
    log(this.name, `capital: wrapped ${fmt(share, 18, 6)} ETH into WETH (${short(h)})${rc.status === "success" ? "" : " REVERTED: own WETH"}`);
    return rc.status === "success";
  }

  /** Whether this market's top-ups are decided by verified proofs (read once). A gateway supply's
   *  `Supply.user` is the gateway, so only a proof (collateral rose) can credit it, never the reporter. */
  private verifiedMarket?: boolean;
  private async marketVerified(): Promise<boolean> {
    if (this.verifiedMarket === undefined) {
      const v = await view<{ markets: number[] } | null>("get_verify_config").catch(() => null);
      this.verifiedMarket = !!v?.markets?.includes(this.x.marketId);
    }
    return this.verifiedMarket;
  }

  private async onTopUp(r: Rescue) {
    const m = r.members.find((m) => m.steward === this.account && !m.confirmed);
    if (!m) return;
    const key = `${r.id}`;
    if (this.supplied.has(key)) return;
    // a supply landing after the deadline would be a gift to the borrower: don't start one this late
    if (nowNs() > BigInt(r.topup_deadline) - TOPUP_MARGIN_NS) return;
    const pos = await view<Position>("get_position", { position_id: r.position_id });
    this.supplied.add(key);
    this.remember({ rescue: r.id, outcome: "won", bps: m.premium_bps });
    let sent = false;
    // where the top-up window goes: seconds after the auction closed (deadline minus the window)
    // (timing only: a failed read never holds up the top-up; 120 s is the contract's default window)
    const windowNs = await view<Params>("get_params").then((x) => BigInt(x.topup_deadline_ns), () => 120_000_000_000n);
    const closedMs = Number((BigInt(r.topup_deadline) - windowNs) / 1_000_000n);
    const since = () => ((Date.now() - closedMs) / 1000).toFixed(1);
    const seenAt = since();
    let sentAt = "";
    try {
      await this.prep.get(r.id); // the preparation after the bid, if still running (never throws)
      const a = await marketAssets(this.x.marketId, this.x.pub);
      const share = BigInt(m.share_units);
      if (this.treasuryLive) {
        const need = collateralNeed(treasuryChainOf(this.x.evm)!, a.cSym, share, 0, this.network);
        const bring = need ? this.bringFunds("topup", r.id, need.accept, share, Number(BigInt(r.topup_deadline) / 1_000_000n)) : Promise.resolve();
        // a bring that fails or runs late falls back to what is already held here, when that covers the
        // share; otherwise nothing is sent and the next tick tries again (never a top-up without the funds)
        await bring.catch(async (e) => {
          const chain = treasuryChainOf(this.x.evm)!;
          const held = { eth: await this.x.pub.getBalance({ address: this.evm.address }), token: (await this.x.pub.readContract({ address: a.collateral, abi: erc20Abi, functionName: "balanceOf", args: [this.evm.address] })) as bigint };
          const why = (e as Error).message.split("\n")[0];
          if (!heldCoversTopup(held, share, chain)) throw new Error(`treasury: top-up for rescue ${r.id}: ${why}; what is held here doesn't cover the share yet`);
          log(this.name, `treasury: top-up for rescue ${r.id}: ${why}; topping up with what is held here`);
        });
      }
      const gatewayOk = a.cSym === "WETH" && !!this.x.aave.wethGateway && (await this.marketVerified());
      const viaGateway = (intentsCapitalOn(this.x.evm, cfg.nearNetwork, a.cSym, !!this.intents) || this.topupFromEth) && gatewayOk;
      let tx: Hex;
      let usedGateway = false;
      const ethReady = this.topupFromEth && gatewayOk ? (await this.x.pub.getBalance({ address: this.evm.address })) >= share + 300_000n * (await this.x.pub.getGasPrice()) * 2n : false;
      if ((ethReady || (intentsCapitalOn(this.x.evm, cfg.nearNetwork, a.cSym, !!this.intents) && (await this.capitalViaIntents(a.collateral, share, r, { wrap: !viaGateway })))) && viaGateway) {
        // the delivered ETH goes straight in through Aave's gateway, on behalf of the position
        usedGateway = true;
        tx = await this.write(this.x.aave.wethGateway!, GATEWAY_ABI, "depositETH", [this.x.aave.pool, pos.evm_address, 0], () => {
          sent = true;
          sentAt = since();
          this.toppedUp.add(r.id);
        }, share);
      } else {
        if (!intentsCapitalOn(this.x.evm, cfg.nearNetwork, a.cSym, !!this.intents)) await serialWrite(this.writeKey, () => sourceCapital(this.name, this.evm, a.collateral, a.cSym, share, a.cDec, onOf(this.x)));
        await this.approveOnce(a.collateral);
        tx = await this.write(this.x.aave.pool, poolAbi, "supply", [a.collateral, share, pos.evm_address, 0], () => {
          sent = true;
          sentAt = since();
          this.toppedUp.add(r.id);
        });
      }
      log(this.name, `won rescue ${r.id}: supplied ${fmt(BigInt(m.share_units), a.cDec)} ${usedGateway ? "ETH through Aave's gateway" : a.cSym} onBehalfOf the position (${this.x.evm} ${short(tx)})`);
      const leftS = (Number(BigInt(r.topup_deadline) / 1_000_000n) - Date.now()) / 1000;
      log(this.name, `rescue ${r.id} top-up timing: seen ${seenAt} s after the close, signed and sent ${sentAt} s, mined ${since()} s · ${leftS.toFixed(1)} s of the window left`);
      this.onAction?.("top-up", tx);
    } catch (e) {
      // Nothing broadcast (e.g. a load-balanced RPC node that hasn't seen our approve yet): the next
      // tick tries again. Once a supply is broadcast it is never resent, so it can't land twice.
      if (!sent) this.supplied.delete(key);
      throw e;
    }
  }

  private async onOpen(r: Rescue, params: Params) {
    const mine = r.members.find((m) => m.steward === this.account && m.claim_id);
    if (!mine) return;
    const claim = await view<Claim>("get_claim", { token_id: mine.claim_id });
    if (claim.status !== "open" || claim.owner !== this.account) return;
    const pos = await view<Position>("get_position", { position_id: r.position_id });
    if (pos.open_rescues[0] !== r.id) return; // oldest first
    // The contract only decides on a reading at least as new as the position's last event
    const books = await view<{ last_event_block: number }>("get_books", { position_id: r.position_id });
    if (!pos.health || pos.health.block < books.last_event_block) return;
    // the claim's own deadline, fixed when it opened (a later window change doesn't move it)
    const expired = nowNs() >= BigInt(claim.expires_at);
    const nh = await view<[string, string, string] | null>("get_net_health", { position_id: r.position_id });
    const early = nh != null && BigInt(nh[1]) < BigInt(params.early_settle_hf_bps) * 10n ** 14n;
    if (!expired && !early) return;
    // Starting commits this steward to repay part of the debt and closes the borrower's buy-back
    // (a proven payment still buys the claims back until a settlement starts): wait out the grace
    // unless the claims are at risk.
    const graceEndNs = BigInt(claim.expires_at) + BigInt(this.graceS) * 1_000_000_000n;
    const graceLeftS = Math.max(0, Number(graceEndNs - nowNs()) / 1e9);
    const a = await marketAssets(this.x.marketId, this.x.pub);
    const claims = await Promise.all(r.members.filter((x) => x.claim_id).map((x) => view<Claim>("get_claim", { token_id: x.claim_id })));
    const owed = claims.filter((x) => x.status === "open").reduce((s, x) => s + BigInt(x.owed_units), 0n);
    const h = pos.health;
    const need = expectedRepayUnits({ collBase: BigInt(h.collateral_base), debtBase: BigInt(h.debt_base), owedUnits: owed, collPriceBase: BigInt(h.collateral_price_base), debtPriceBase: BigInt(h.debt_price_base), collDec: a.cDec, debtDec: a.dDec, ltBps: BigInt(a.ltBps), targetBps: BigInt(params.target_hf_bps) });
    await this.buyRepay(r.id, a.debt, need);
    const go = settleDecision({ have: await balanceOn(this.x, a.debt, this.evm.address), need, canSource: canSourceDebt(this.x), early, graceLeftS });
    if (!go.go) return this.note(r.id, `claim ${claim.token_id}: ${go.why} (until ${new Date(Number(graceEndNs / 1_000_000n)).toISOString().slice(11, 19)} UTC; a late buy-back still commits)`);
    const c = await call(this.account, "start_settlement", { rescue_id: r.id });
    log(this.name, `claim ${claim.token_id} ${early ? "net HF below early level" : "expired"}: ${go.why} (${fmt(need, a.dDec)} ${a.dSym} expected) → start_settlement ${short(c.hash)}`);
    this.onAction?.("start_settlement", c.hash);
  }

  private async onSettling(r: Rescue) {
    const s = r.settlement!;
    if (s.repay_confirmed) return;
    if (s.settler !== this.account) {
      // Take over a stalled repayment after 3 min
      const stalled = nowNs() >= BigInt(s.started_at) + TAKEOVER_AFTER_NS;
      if (!stalled) return;
      // taking over without the repay amount would only stall it again
      const a = await marketAssets(this.x.marketId, this.x.pub);
      const need = BigInt(s.repay_units);
      await this.buyRepay(r.id, a.debt, need);
      const go = takeoverDecision({ have: await balanceOn(this.x, a.debt, this.evm.address), need, canSource: canSourceDebt(this.x) });
      if (!go.go) return this.note(r.id, `settlement ${r.id} stalled, not taking over: ${go.why} (${fmt(need, a.dDec)} ${a.dSym} needed)`);
      const c = await call(this.account, "take_over_settlement", { rescue_id: r.id });
      log(this.name, `settlement ${r.id} stalled → took it over ${short(c.hash)}`);
      return;
    }
    if (this.repaid.has(r.id) || BigInt(s.repay_units) === 0n) return;
    this.repaid.add(r.id);
    let sent = false;
    try {
      const [pos, w] = await Promise.all([view<Position>("get_position", { position_id: r.position_id }), view<Watch | null>("get_watch", { position_id: r.position_id }).catch(() => null)]); // older contract: no watch
      // a verified start: the contract confirms the repay from the scaled debt drop
      const need = w?.settle?.rescue_id === r.id ? BigInt(w.settle.need) : undefined;
      const a = await marketAssets(this.x.marketId, this.x.pub);
      const di = need ? ((await this.x.pub.readContract({ address: this.x.aave.pool, abi: poolAbi, functionName: "getReserveNormalizedVariableDebt", args: [a.debt] })) as bigint) : 0n;
      const amount = settlementRepayUnits(BigInt(s.repay_units), need, di);
      await serialWrite(this.writeKey, () => ensureTokens(this.evm, a.debt, amount, onOf(this.x)));
      await this.approveOnce(a.debt);
      const tx = await this.write(this.x.aave.pool, poolAbi, "repay", [a.debt, amount, 2n, pos.evm_address], () => (sent = true));
      log(this.name, `settlement ${r.id}: repaid ${fmt(amount, a.dDec)} ${a.dSym} onBehalfOf the position${need ? " (covers the proven scaled drop)" : ""} (${this.x.evm} ${short(tx)})`);
      this.onAction?.("settlement repay", tx);
    } catch (e) {
      if (!sent) this.repaid.delete(r.id); // nothing broadcast: try again next tick
      throw e;
    }
  }

  async run(intervalMs = 2000) {
    this.running = true;
    log(this.name, `${this.account} · ${cfg.contract} market ${this.x.marketId} · wallet ${short(this.evm.address)}${this.signer === "mpc" ? " (home address, signed by NEAR MPC, no EVM key)" : ""}`);
    while (this.running) {
      try {
        await this.ensureRegistered();
        // optional: test tokens from Aave's faucet and Pool approvals, so a won top-up is one tx
        if (setting("STEWARD_FUND_ON_START") === "true") await this.fund();
        break;
      } catch (e) {
        log(this.name, `start-up failed: ${(e as Error).message}; retrying in 30 s`);
        await new Promise((r) => setTimeout(r, 30_000));
      }
    }
    if (aiEnabled()) {
      const c = aiConfig();
      log(this.name, `[ai] tuning on: ${c.models.join(" → ")} @ ${c.host}, every ${AI_EVERY_MS / 3_600_000} h, each proposal checked against the steward's own data`);
      const w = aiWarning();
      if (w) log(this.name, `[ai] ${w}`);
    }
    // Two speeds: full speed while a rescue on this market is live; the idle interval otherwise
    // (STEWARD_IDLE_INTERVAL_MS, default = the full-speed interval). Repeated failures (a
    // throttled RPC) back off up to a minute and recover on their own.
    const idleMs = Number(setting("STEWARD_IDLE_INTERVAL_MS") ?? intervalMs);
    let failures = 0;
    let statsAt = Date.now();
    while (this.running) {
      try {
        await this.tick();
        failures = 0;
      } catch (e) {
        failures++;
        log(this.name, `tick failed${failures > 1 ? ` (${failures} in a row)` : ""}: ${(e as Error).message}`);
      }
      if (Date.now() - statsAt >= 10 * 60_000) {
        const s = this.rescues.stats;
        log(this.name, `${viewReport(Date.now() - statsAt)}${s.feed + s.near ? ` · rescue list: feed ${s.feed}, NEAR ${s.near}` : ""}`);
        this.rescues.stats = { feed: 0, near: 0 };
        statsAt = Date.now();
      }
      this.maybeAdjust();
      await new Promise((r) => setTimeout(r, pollDelay(this.busy ? intervalMs : idleMs, failures)));
    }
  }
  stop() {
    this.running = false;
  }
}

export const NEAR_BOND = NEAR / 10n;

/** The most a steward may bid: its configured risk limit, and (where it can't source more) what its
 *  wallet holds. A bid it can't cover would lose its bond and leave the position unrescued. */
/** The configured capacity for a market's collateral: one number for every market, or `SYM:amount` pairs
 *  (comma-separated, symbol case-insensitive). Unset, unparsable or a token not listed: undefined. */
export function capacityFor(spec: string | undefined, symbol: string): number | undefined {
  if (!spec || !spec.trim()) return undefined;
  if (!spec.includes(":")) {
    const n = Number(spec);
    return Number.isFinite(n) && n >= 0 ? n : undefined;
  }
  for (const part of spec.split(",")) {
    const [sym, amt] = part.split(":").map((x) => x.trim());
    if (sym && sym.toUpperCase() === symbol.toUpperCase()) {
      const n = Number(amt);
      return Number.isFinite(n) && n >= 0 ? n : undefined;
    }
  }
  return undefined;
}

export function bidCapacity(configured: bigint | undefined, walletUnits: bigint | undefined): bigint | undefined {
  if (walletUnits === undefined) return configured;
  return configured === undefined || walletUnits < configured ? walletUnits : configured;
}

/** The NEAR Intents setting from the environment: seconds to wait for a delivery (unset, empty, zero
 *  or not a number: off; never more than 10 minutes, a top-up window is only a few). */
/** Gas a home keeps for the top-up it buys through Intents (Aave's gateway deposit, L1 fee included,
 *  with wide room): Base costs cents, Ethereum far more. */
export const INTENTS_GAS_RESERVE_WEI: Record<string, bigint> = { base: 200_000_000_000_000n, ethereum: 3_000_000_000_000_000n };
/** What to buy through Intents for a share: the share, plus the gas reserve the home is missing. */
export function intentsBuyAmount(share: bigint, homeEthWei: bigint, evm: string): bigint {
  const reserve = INTENTS_GAS_RESERVE_WEI[evm] ?? 0n;
  return homeEthWei >= reserve ? share : share + (reserve - homeEthWei);
}

export function intentsFrom(v: string | undefined): { maxWaitMs: number } | undefined {
  const s = Number(v);
  if (!v || !Number.isFinite(s) || s <= 0) return undefined;
  return { maxWaitMs: Math.min(600, s) * 1000 };
}

const GATEWAY_ABI = parseAbi(["function depositETH(address pool, address onBehalfOf, uint16 referralCode) payable"]);
/** Real NEAR Intents capital: Ethereum, Base or Arbitrum One (with NEAR mainnet), WETH collateral, opted in. */
export function intentsCapitalOn(evm: string, nearNetwork: string, collateralSymbol: string, optedIn: boolean): boolean {
  return optedIn && nearNetwork === "mainnet" && (evm === "ethereum" || evm === "base" || evm === "arbitrum") && collateralSymbol === "WETH";
}
