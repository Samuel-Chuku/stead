// The list pages' data (positions, rescues, claims, stewards), built from the contracts' own
// records: get_position, get_rescues, get_claim, get_roles, get_market. Read-only. `buildRecords`
// is pure (tested offline); `fetchRecords` reads the views through any view function.
import { knownSymbol } from "./chains.js";
import { chainName } from "./chains.js";
import type { Claim, Position, Rescue } from "./types.js";
import { stewardOf } from "./rescuelog.js";

export type MarketRec = { id: number; chainId: number; collateral: string; debt: string; cDec: number; dDec: number; cSym: string; dSym: string };
export type RawContract = { contract: string; positions: Position[]; rescues: Rescue[]; claims: Claim[]; markets: MarketRec[]; stewards: string[] };

export type PositionRow = {
  key: string;
  contract: string;
  id: number;
  owner: string;
  pair: string;
  chain: string;
  hf: number | null;
  hfBlock: number | null;
  /** "verified" (OutLayer proof) or the reporter's name. */
  hfSource: string | null;
  hfAtMs: number | null;
  collateralUsd: number | null;
  debtUsd: number | null;
  status: "in rescue" | "below trigger" | "protected" | "no reading" | "empty";
  openRescues: number[];
};
export type RescueRow = {
  key: string;
  contract: string;
  id: number;
  positionId: number;
  pair: string;
  chain: string;
  state: string;
  openedAtMs: number;
  topUp: string;
  asset: string;
  topUpUsd: number;
  capBps: number;
  bids: number;
  winners: { steward: string; bps: number; share: string }[];
  premiumUsd: number;
  claims: string[];
  /** A recording of this rescue exists (its own page, every step linked). */
  recorded?: boolean;
  /** The trigger's NEAR transaction (the reading that opened the auction). */
  triggerUrl?: string;
};
export type ClaimRow = {
  token: string;
  contract: string;
  rescueId: number;
  positionId: number;
  owner: string;
  share: string;
  premium: string;
  owed: string;
  asset: string;
  bps: number;
  status: string;
  expiresAtMs: number;
  /** Links from the rescue's recording: where the claim was minted, and where it was paid. */
  mintUrl?: string;
  paidUrl?: string;
  paidTransferUrl?: string;
  topupUrl?: string;
};
export type StewardRow = { name: string; account: string; contracts: string[]; bids: number; wins: number; claimsOpen: number; claimsTotal: number; premiumUsd: number; lastWinAtMs: number | null };
export type Records = { version: 1; generated: string; contracts: string[]; positions: PositionRow[]; rescues: RescueRow[]; claims: ClaimRow[]; stewards: StewardRow[] };

// each market's chain by its id (chains.ts): a Base record is never labelled Ethereum
const TRIGGER = 1.15;
const usd = (base: string | number | bigint) => Number(BigInt(base)) / 1e8;
const nsToMs = (ns: string) => Number(BigInt(ns) / 1_000_000n);
/** Token units as a decimal string, trimmed (exact: no float rounding). */
export function units(v: string, dec: number): string {
  const s = BigInt(v).toString().padStart(dec + 1, "0");
  const whole = s.slice(0, s.length - dec), frac = s.slice(s.length - dec).replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole;
}
/** Stead's own stewards by short name, anyone else's by full account (rescuelog.ts). */
const short = (account: string) => stewardOf(account) ?? account;

export function buildRecords(all: RawContract[], now = new Date()): Records {
  const out: Records = { version: 1, generated: now.toISOString(), contracts: all.map((c) => c.contract), positions: [], rescues: [], claims: [], stewards: [] };
  const stew = new Map<string, StewardRow>();
  const steward = (account: string, contract: string) => {
    // one row per account: patient.steadfi.testnet and patient.usestead.near are two stewards
    const name = short(account);
    let s = stew.get(account);
    if (!s) stew.set(account, (s = { name, account, contracts: [], bids: 0, wins: 0, claimsOpen: 0, claimsTotal: 0, premiumUsd: 0, lastWinAtMs: null }));
    if (!s.contracts.includes(contract)) s.contracts.push(contract);
    return s;
  };
  for (const c of all) {
    const market = new Map(c.markets.map((m) => [m.id, m]));
    const pos = new Map(c.positions.map((p) => [p.id, p]));
    const mOf = (pid: number) => market.get(pos.get(pid)?.market_id ?? -1);
    for (const s of c.stewards) steward(s, c.contract);

    for (const p of c.positions) {
      const m = market.get(p.market_id);
      const h = p.health;
      const hf = h ? Number(BigInt(h.hf_wad) / 10n ** 12n) / 1e6 : null;
      const coll = h ? usd(h.collateral_base) : null;
      const inRescue = p.active_auction !== null || p.open_rescues.length > 0;
      out.positions.push({
        key: `${c.contract}#p${p.id}`,
        contract: c.contract,
        id: p.id,
        owner: p.owner,
        pair: m ? `${m.cSym}/${m.dSym}` : `market ${p.market_id}`,
        chain: m ? chainName(m.chainId) : "?",
        hf: hf !== null && hf > 1e6 ? null : hf, // no debt: Aave reports the max value
        hfBlock: h?.block ?? null,
        hfSource: h?.source ?? null,
        hfAtMs: h ? nsToMs(h.at_ns) : null,
        collateralUsd: coll,
        debtUsd: h ? usd(h.debt_base) : null,
        // under a cent of collateral and no debt is what an unwound position leaves (aToken dust): empty
        status: inRescue ? "in rescue" : !h ? "no reading" : coll === 0 || (coll !== null && coll < 0.01 && usd(h.debt_base) === 0) ? "empty" : hf !== null && hf < TRIGGER ? "below trigger" : "protected",
        openRescues: [...(p.active_auction !== null ? [p.active_auction] : []), ...p.open_rescues],
      });
    }

    for (const r of c.rescues) {
      const m = mOf(r.position_id);
      const winners = r.members.map((x) => ({ steward: short(x.steward), bps: x.premium_bps, share: m ? units(x.share_units, m.cDec) : x.share_units }));
      out.rescues.push({
        key: `${c.contract}#${r.id}`,
        contract: c.contract,
        id: r.id,
        positionId: r.position_id,
        pair: m ? `${m.cSym}/${m.dSym}` : "?",
        chain: m ? chainName(m.chainId) : "?",
        state: r.state,
        openedAtMs: nsToMs(r.opened_at),
        topUp: m ? units(r.topup_units, m.cDec) : r.topup_units,
        asset: m?.cSym ?? "",
        topUpUsd: usd(r.topup_base),
        capBps: r.cap_bps,
        bids: r.bids.length,
        winners,
        premiumUsd: r.members.reduce((a, x) => a + usd(x.premium_base), 0),
        claims: r.members.map((x) => x.claim_id).filter((x): x is string => !!x),
      });
      for (const b of r.bids) steward(b.steward, c.contract).bids++;
      for (const x of r.members) {
        const s = steward(x.steward, c.contract);
        s.wins++;
        s.premiumUsd += usd(x.premium_base);
        s.lastWinAtMs = Math.max(s.lastWinAtMs ?? 0, nsToMs(r.opened_at));
      }
    }

    for (const cl of c.claims) {
      const m = mOf(cl.position_id);
      const dec = m?.cDec ?? 18;
      out.claims.push({
        token: cl.token_id,
        contract: c.contract,
        rescueId: cl.rescue_id,
        positionId: cl.position_id,
        owner: short(cl.owner),
        share: units(cl.share_units, dec),
        premium: units(cl.premium_units, dec),
        owed: units(cl.owed_units, dec),
        asset: m?.cSym ?? "",
        bps: cl.premium_bps,
        status: cl.status,
        expiresAtMs: nsToMs(cl.expires_at),
      });
      const s = steward(cl.owner, c.contract);
      s.claimsTotal++;
      if (cl.status === "open") s.claimsOpen++;
    }
  }
  out.positions.sort((a, b) => a.contract.localeCompare(b.contract) || b.id - a.id);
  out.rescues.sort((a, b) => b.openedAtMs - a.openedAtMs);
  out.claims.sort((a, b) => b.expiresAtMs - a.expiresAtMs);
  out.stewards = [...stew.values()].sort((a, b) => b.wins - a.wins || a.name.localeCompare(b.name));
  return out;
}

/** Read one contract's records. `view` is any read-only view call; `symbol` resolves a token address. */
export async function fetchContract(contract: string, view: <T>(contract: string, method: string, args: object) => Promise<T>, symbol: (address: string) => Promise<string>): Promise<RawContract> {
  const rescues: Rescue[] = [];
  // the contract returns at most 50 rescues a call: asking for more ended the list at 50
  for (let from = 0; ; from += 50) {
    const page = await view<Rescue[]>(contract, "get_rescues", { from, limit: 50 });
    rescues.push(...page);
    if (page.length < 50) break;
  }
  const positions: Position[] = [];
  for (let id = 0, misses = 0; misses < 3; id++) {
    const p = await view<Position | null>(contract, "get_position", { position_id: id });
    if (p) {
      positions.push(p);
      misses = 0;
    } else misses++;
  }
  const claims: Claim[] = [];
  for (const id of rescues.flatMap((r) => r.members.map((m) => m.claim_id)).filter((x): x is string => !!x)) {
    const cl = await view<Claim | null>(contract, "get_claim", { token_id: id });
    if (cl) claims.push(cl);
  }
  const markets: MarketRec[] = [];
  for (const id of new Set(positions.map((p) => p.market_id))) {
    const m = await view<{ chain_id: number; collateral: string; debt: string; collateral_decimals: number; debt_decimals: number } | null>(contract, "get_market", { market_id: id });
    if (!m) continue;
    // a token the chain registry knows is named from it (an explorer of another chain can't name it)
    const sym = async (a: string) => knownSymbol(a) ?? symbol(a).catch(() => a.slice(0, 8));
    markets.push({ id, chainId: m.chain_id, collateral: m.collateral, debt: m.debt, cDec: m.collateral_decimals, dDec: m.debt_decimals, cSym: await sym(m.collateral), dSym: await sym(m.debt) }); // the local fork copies Sepolia: same token addresses
  }
  const roles = await view<[string, string[], string[], boolean]>(contract, "get_roles", {});
  return { contract, positions, rescues, claims, markets, stewards: roles[2] };
}

type Ev = { kind: string; claim?: string | null; steward?: string; evidence?: { url?: string }; transfer?: { url?: string } };
/** Add transaction links from recorded rescues: `logs` maps "<contract>#<id>" to the rescue's events. */
export function linkRecords(r: Records, logs: Map<string, { events: Ev[] }>): Records {
  for (const x of r.rescues) {
    const log = logs.get(x.key);
    if (!log) continue;
    x.recorded = true;
    x.triggerUrl = log.events.find((e) => e.kind === "TRIGGER")?.evidence?.url;
  }
  for (const c of r.claims) {
    const log = logs.get(`${c.contract}#${c.rescueId}`);
    if (!log) continue;
    const mint = log.events.find((e) => e.kind === "CLAIM_MINTED" && e.claim === c.token);
    const paid = log.events.find((e) => e.kind === "PAYOUT" && e.claim === c.token);
    const top = log.events.find((e) => e.kind === "TOPUP_SENT" && e.steward === c.owner);
    c.mintUrl = mint?.evidence?.url;
    c.paidUrl = paid?.evidence?.url;
    c.paidTransferUrl = paid?.transfer?.url;
    c.topupUrl = top?.evidence?.url;
  }
  return r;
}

/** A closed or empty position (nothing on Aave, nothing waiting, no auction or claim) is re-read this
 *  often at most, unless an activity check names it first. */
export const POSITION_SWEEP_MS = 30 * 60_000;
const FINAL_STATES = ["bought_back", "settled", "failed"];

/** Whether a position can change on its own and is read on every refresh: anything on Aave, a
 *  transaction waiting, an auction or a claim, or never read. */
export function isLivePosition(p: Position): boolean {
  if (p.pending !== null || p.active_auction !== null || p.open_rescues.length > 0 || !p.health) return true;
  return BigInt(p.health.collateral_base) > 0n || BigInt(p.health.debt_base) > 0n;
}

type View = <T>(contract: string, method: string, args: object) => Promise<T>;

/** One contract's records, kept between refreshes. A bought-back, settled or failed rescue never
 *  changes again, nor do its claims once read after it ended: they are read once. Live rescues,
 *  live positions and positions an activity check names are read every refresh; a closed position
 *  every 30 minutes; new ids as they appear. Gives the same RawContract as `fetchContract`. */
export class ContractCache {
  private rescues = new Map<number, Rescue>();
  private rescueFrom = 0;
  private positions = new Map<number, { v: Position; at: number }>();
  private nextPosition = 0;
  private claims = new Map<string, Claim>();
  private claimsDone = new Set<string>(); // read after their rescue ended: never change again
  private markets = new Map<number, { v: MarketRec; at: number }>();
  private roles?: { v: string[]; at: number };
  constructor(readonly contract: string) {}

  /** The rescue's position (for an activity naming a rescue id), if known. */
  positionOfRescue(id: number): number | undefined {
    return this.rescues.get(id)?.position_id;
  }

  async refresh(view: View, symbol: (address: string) => Promise<string>, touched: Set<number> | "all" = new Set(), now = Date.now()): Promise<RawContract> {
    const c = this.contract;
    // rescues: from the oldest one still live (everything below it is final)
    for (let from = this.rescueFrom; ; ) {
      const page = await view<Rescue[]>(c, "get_rescues", { from, limit: 50 });
      for (const r of page) this.rescues.set(r.id, r);
      if (page.length < 50) break;
      from = page[page.length - 1].id + 1;
    }
    const all = [...this.rescues.values()];
    const live = all.filter((r) => !FINAL_STATES.includes(r.state));
    this.rescueFrom = live.length ? Math.min(...live.map((r) => r.id)) : all.length ? Math.max(...all.map((r) => r.id)) + 1 : this.rescueFrom;
    // positions: live ones, ones with a live rescue or named by activity, the rest on the sweep
    const hot = new Set(live.map((r) => r.position_id));
    for (const [id, cached] of this.positions) {
      const due = touched === "all" || touched.has(id) || hot.has(id) || isLivePosition(cached.v) || now - cached.at >= POSITION_SWEEP_MS;
      if (!due) continue;
      const p = await view<Position | null>(c, "get_position", { position_id: id });
      if (p) this.positions.set(id, { v: p, at: now });
    }
    // new ids (positions are numbered in order and never removed)
    for (;;) {
      const p = await view<Position | null>(c, "get_position", { position_id: this.nextPosition });
      if (!p) break;
      this.positions.set(this.nextPosition, { v: p, at: now });
      this.nextPosition++;
    }
    // claims: every claim of a live rescue; a finished rescue's claims once more after it ended
    for (const r of all) {
      const ended = FINAL_STATES.includes(r.state);
      for (const id of r.members.map((m) => m.claim_id).filter((x): x is string => !!x)) {
        if (this.claimsDone.has(id)) continue;
        const cl = await view<Claim | null>(c, "get_claim", { token_id: id });
        if (cl) this.claims.set(id, cl);
        if (ended) this.claimsDone.add(id);
      }
    }
    // markets (rarely change) and stewards: on the sweep and every 10 minutes
    for (const id of new Set([...this.positions.values()].map((x) => x.v.market_id))) {
      const m = this.markets.get(id);
      if (m && now - m.at < POSITION_SWEEP_MS) continue;
      const v = await view<{ chain_id: number; collateral: string; debt: string; collateral_decimals: number; debt_decimals: number } | null>(c, "get_market", { market_id: id });
      if (!v) continue;
      const sym = async (a: string) => knownSymbol(a) ?? symbol(a).catch(() => a.slice(0, 8));
      this.markets.set(id, { v: { id, chainId: v.chain_id, collateral: v.collateral, debt: v.debt, cDec: v.collateral_decimals, dDec: v.debt_decimals, cSym: await sym(v.collateral), dSym: await sym(v.debt) }, at: now });
    }
    if (!this.roles || now - this.roles.at >= 10 * 60_000) {
      const roles = await view<[string, string[], string[], boolean]>(c, "get_roles", {});
      this.roles = { v: roles[2], at: now };
    }
    const byId = <T extends { id: number }>(xs: T[]) => xs.sort((a, b) => a.id - b.id);
    return {
      contract: c,
      positions: byId([...this.positions.values()].map((x) => x.v)),
      rescues: byId(all),
      claims: [...this.claims.values()],
      markets: byId([...this.markets.values()].map((x) => x.v)),
      stewards: this.roles.v,
    };
  }
}
