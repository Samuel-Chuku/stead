// The borrow page's first reads, made fast: the markets all at once; the account's positions from the
// live feed's copy of the contract where it keeps one (mainnet), else from the chain eight at a time
// (the contract has no list by owner); and what this browser saw last time, drawn at once and then
// replaced by the fresh reads.
import type { Address } from "viem";
import { chainById } from "../../../stewards/src/chains";
import { contractSnapshot } from "../own/snapshot";
import { BORROW_NET, type Net } from "./logic";
import { steadView } from "./net";
import type { Market, MarketExt, Position } from "./page";

export type MarketRow = Market & { ext: MarketExt | null };

const MAX_MARKETS = 12;
/** Every market of the contract (ids are dense from 0), each with its extension; read in parallel. */
export async function readMarkets(net: Net): Promise<MarketRow[]> {
  const ids = [...Array(MAX_MARKETS).keys()];
  const got = await Promise.all(
    ids.map(async (i) => {
      const [m, ext] = await Promise.all([steadView<Omit<Market, "id"> | null>(net, "get_market", { market_id: i }).catch(() => null), steadView<MarketExt | null>(net, "get_market_ext", { market_id: i }).catch(() => null)]);
      return m ? { ...(m as Market), id: i, ext } : null;
    }),
  );
  const out: MarketRow[] = [];
  for (const m of got) {
    if (!m) break; // the first missing id ends the list
    if (chainById(m.chain_id)?.rpcs.length) out.push(m);
  }
  return out;
}

/** One position by id: retried through a busy node; null only when the contract says there is none. */
async function positionAt(net: Net, id: number): Promise<Omit<Position, "id"> | null> {
  for (let t = 0; t < 4; t++) {
    try {
      return await steadView<Omit<Position, "id"> | null>(net, "get_position", { position_id: id });
    } catch {
      await new Promise((r) => setTimeout(r, 800 * (t + 1)));
    }
  }
  throw new Error("NEAR RPC is busy: try again in a moment");
}

const BATCH = 8;
/** The account's positions. Mainnet: the feed's copy when it is fresh. Otherwise the chain, eight ids
 *  at a time, until three ids in a row hold no position. */
export async function readPositions(net: Net, account: string): Promise<Position[]> {
  if (net === "mainnet") {
    const snap = await contractSnapshot(BORROW_NET.mainnet.contract);
    if (snap) return (snap.raw.positions as unknown as Position[]).filter((p) => p.owner === account);
  }
  const mine: Position[] = [];
  let misses = 0;
  for (let from = 0; from < 400 && misses < 3; from += BATCH) {
    const got = await Promise.all([...Array(BATCH).keys()].map((k) => positionAt(net, from + k)));
    for (let k = 0; k < got.length && misses < 3; k++) {
      const p = got[k];
      if (!p) {
        misses++;
        continue;
      }
      misses = 0;
      if (p.owner === account) mine.push({ ...(p as Position), id: from + k });
    }
  }
  return mine;
}

// what this browser saw last time, per network and account (positions change; the next read replaces them)
const KEY = "stead.borrow.seen.v1";
type Seen = { home: Address | null; markets: MarketRow[]; positions: Position[]; at: number };
export function recall(net: Net, account: string): Seen | null {
  try {
    const all = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Record<string, Seen>;
    const s = all[`${net}:${account}`];
    return s && Date.now() - s.at < 7 * 86_400_000 ? s : null;
  } catch {
    return null;
  }
}
export function remember(net: Net, account: string, s: Omit<Seen, "at">) {
  try {
    const all = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Record<string, Seen>;
    all[`${net}:${account}`] = { ...s, at: Date.now() };
    // keep the last 10 accounts
    const keys = Object.keys(all).sort((a, b) => all[b].at - all[a].at).slice(0, 10);
    localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(keys.map((k) => [k, all[k]]))));
  } catch {
    /* private mode: the page just reads fresh each time */
  }
}
