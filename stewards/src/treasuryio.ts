// The treasury against the real chains: balances read through each chain's nodes (the RPC plan) and
// NEAR, quotes from NEAR Intents, and the time model from the steward's measured timings. Read and quote
// only: nothing here moves money.
import { join } from "node:path";
import type { Address } from "viem";
import { REPO, type EvmKind } from "./config.js";
import { chainContext, type ChainContext } from "./chain.js";
import { viewAt } from "./near.js";
import { ERC20_BALANCE, assetByKey, assetsFor, readInventory, type Asset, type AssetKey, type Inventory, type TreasuryChain, type TreasuryReads } from "./treasury.js";
import { quoteAll, type Quote } from "./quoter.js";
import { candidates, capacity, plan, sourceKey, type Need, type Plan, type TimeModel } from "./routeplan.js";
import { Timings, aiReserveMs } from "./timings.js";
import { TIDEPOOL_MAX_OUT, type Venue } from "./venue.js";

const CHAIN_IDS: Record<Exclude<TreasuryChain, "near">, number> = { ethereum: 1, base: 8453, arbitrum: 42161, sepolia: 11155111, "base-sepolia": 84532, "arbitrum-sepolia": 421614 };
const contexts = new Map<string, ChainContext>();
export function ctxOf(chain: Exclude<TreasuryChain, "near">): ChainContext {
  let c = contexts.get(chain);
  if (!c) contexts.set(chain, (c = chainContext(chain as Exclude<EvmKind, "fork">, CHAIN_IDS[chain], 0)));
  return c;
}

/** The treasury chain of a market's EVM side (null for the local fork). */
export const treasuryChainOf = (evm: EvmKind): TreasuryChain | null => (evm === "fork" ? null : (evm as TreasuryChain));

export const realReads: TreasuryReads = {
  native: (chain, who) => ctxOf(chain as Exclude<TreasuryChain, "near">).pub.getBalance({ address: who }),
  erc20: async (chain, token, who) => (await ctxOf(chain as Exclude<TreasuryChain, "near">).pub.readContract({ address: token, abi: ERC20_BALANCE, functionName: "balanceOf", args: [who] })) as bigint,
  nep141: async (contract, account) => BigInt((await viewAt<string>(contract, "ft_balance_of", { account_id: account })) ?? "0"),
};

const timingsByName = new Map<string, Timings>();
/** One timing record per steward, shared by every market it serves. */
export function timingsFor(steward: string): Timings {
  let t = timingsByName.get(steward);
  if (!t) timingsByName.set(steward, (t = new Timings(join(REPO, "stewards", "logs", `timings-${steward}.json`))));
  return t;
}

/** How long things take. `measuredFirst` (Tidepool, whose quotes say 60 s for ~30 s deliveries): after
 *  three real deliveries of a pair, their p90 is used instead of the quote's estimate. */
export function timeModel(t: Timings, aiOn: boolean, finalChain: TreasuryChain, measuredFirst = false): TimeModel {
  return {
    sign: (c) => t.p90(`sign:${c}`),
    deliver: (from, to, qs) => (measuredFirst && t.count(`deliver:${from}>${to}`) >= 3 ? t.p90(`deliver:${from}>${to}`) : Math.max(qs * 1000, t.count(`deliver:${from}>${to}`) ? t.p90(`deliver:${from}>${to}`) : 0)),
    aiReserve: aiReserveMs(t, aiOn),
    marginMs: 45_000,
    finalStep: t.p90(`sign:${finalChain}`),
  };
}

export interface Survey {
  need: Need;
  inventory: Inventory;
  plans: Plan[];
  capacity: bigint;
  quotes: Quote[];
  noRoute: string[];
  time: TimeModel;
}

/** Everything the steward would do for `need`, priced and timed, without moving anything. */
export async function survey(who: { home: Address; near: string }, need: Need, network: "mainnet" | "testnet", t: Timings, aiOn: boolean, cap?: bigint, reads: TreasuryReads = realReads, venue?: Venue): Promise<Survey> {
  const assets = assetsFor(network);
  const inventory = await readInventory(reads, who, network);
  const sources = candidates(need, inventory, assets);
  const to = assetByKey(need.accept[0], network) as Asset;
  const want = cap !== undefined && cap > need.units ? cap : need.units;
  // Tidepool takes at most its cap a swap: ask for what one move can bring
  const ask = venue?.name === "tidepool" && want > TIDEPOOL_MAX_OUT ? TIDEPOOL_MAX_OUT : want;
  const results = await quoteAll(sources.map((s) => ({ from: s.asset, to, amountOut: ask, recipient: who.home, refundTo: s.asset.chain === "near" ? who.near : who.home, ...(venue ? { venue } : {}) })));
  const quotes = new Map<string, Quote>();
  const noRoute: string[] = [];
  results.forEach((r, i) => (r.ok ? quotes.set(sourceKey(sources[i]), r.quote) : noRoute.push(`${sourceKey(sources[i])}: ${r.why}`)));
  const time = timeModel(t, aiOn, to.chain, venue?.name === "tidepool");
  return {
    need,
    inventory,
    plans: plan(need, inventory, quotes, sources, time, assets),
    capacity: capacity({ ...need, units: want }, inventory, quotes, sources, time, assets, cap),
    quotes: [...quotes.values()],
    noRoute,
    time,
  };
}

/** A market's need in treasury terms: its collateral on its chain (ETH or WETH for a WETH market). */
export function collateralNeed(chain: TreasuryChain, collateralSymbol: string, units: bigint, timeLeftMs: number, network: "mainnet" | "testnet"): Need | null {
  if (collateralSymbol === "WETH") return { accept: [`${chain}:ETH` as AssetKey, `${chain}:WETH` as AssetKey], units, timeLeftMs };
  const k = `${chain}:${collateralSymbol}` as AssetKey;
  return assetByKey(k, network) ? { accept: [k], units, timeLeftMs } : null;
}
