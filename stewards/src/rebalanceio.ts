// The rebalancer against the real chains: switched on by STEWARD_TREASURY=rebalance on testnet with
// STEWARD_INTENTS_VENUE=tidepool, for the chains of the markets the steward serves. One per steward
// process (not per market): its home is the same address on every chain.
import { parseEther, type Address } from "viem";
import { cfg, setting } from "./config.js";
import { log } from "./log.js";
import { limitsFromEnv } from "./mover.js";
import { realMoveDeps } from "./moverio.js";
import { DEFAULT_REBALANCE, Rebalancer, type RebalanceOutcome } from "./rebalance.js";
import { readInventory, type TreasuryChain } from "./treasury.js";
import { realReads, timingsFor } from "./treasuryio.js";
import { venueFor } from "./venue.js";

const short = (h?: string) => (h ? `${h.slice(0, 10)}…` : "");

/** The steward's rebalancer, or null when it isn't switched on (the reason is logged once). */
export function rebalancerFor(name: string, account: string, home: Address, chains: TreasuryChain[]): Rebalancer | null {
  // "live" bids with these moves too (the steward), and rebalances between rescues all the same
  if (!["rebalance", "live"].includes(setting("STEWARD_TREASURY") ?? "")) return null;
  if (cfg.nearNetwork === "mainnet") {
    log(name, "rebalance: testnet only for now: off");
    return null;
  }
  const venue = venueFor("testnet");
  if (!venue) {
    log(name, "rebalance: needs STEWARD_INTENTS_VENUE=tidepool (NEAR Intents has no official testnet): off");
    return null;
  }
  // STEWARD_REBALANCE_CHAINS narrows it to some of the chains it serves (e.g. base-sepolia,arbitrum-sepolia)
  const only = (setting("STEWARD_REBALANCE_CHAINS") ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  if (only.length) chains = chains.filter((c) => only.includes(c));
  if (chains.length < 2) {
    log(name, `rebalance: needs two chains to move between (has ${chains.join(", ") || "none"}): off`);
    return null;
  }
  const floorSet = setting("STEWARD_REBALANCE_FLOOR_ETH");
  const floor = floorSet ? parseEther(floorSet as `${number}`) : DEFAULT_REBALANCE.floor;
  const who = { name, home, near: account };
  log(name, `rebalance: on, ${venue.label} · chains ${chains.join(", ")} · floor ${Number(floor) / 1e18} ETH each · at most ${Number(DEFAULT_REBALANCE.maxMove) / 1e18} ETH a move, every 10 min, never during a rescue`);
  return new Rebalancer(who, { readInventory: () => readInventory(realReads, who, "testnet"), move: realMoveDeps(who, venue), log: (l) => log(name, l) }, { chains, floor, minMove: DEFAULT_REBALANCE.minMove, maxMove: DEFAULT_REBALANCE.maxMove, network: "testnet" }, limitsFromEnv("testnet"), undefined, undefined, undefined, timingsFor(name));
}

/** One line for what a run did; quiet skips print nothing. */
export function describeOutcome(o: RebalanceOutcome, label: string): string | null {
  if (o.did === "skip") return o.why.startsWith("needs a person") ? `rebalance: ${o.why}` : null;
  if (o.did === "unwrap") return `rebalance: unwrapped ${(Number(o.units) / 1e18).toFixed(4)} WETH to ETH on ${o.chain} (bought-back WETH, back to gas and top-up money) · ${short(o.tx)}`;
  const r = o.record;
  const what = `${(Number(BigInt(r.amountOut)) / 1e18).toFixed(4)} ETH ${r.from.split(":")[0]} → ${r.to.split(":")[0]}`;
  const tail = [r.depositTx ? `deposit ${short(r.depositTx)}` : "", r.deliveryTxs?.length ? `delivered ${r.deliveryTxs.map(short).join(" ")}` : "", r.deliverMs ? `${Math.round(r.deliverMs / 1000)} s` : "", r.note ?? ""].filter(Boolean).join(" · ");
  return `rebalance (${label}): ${o.did === "wait" ? "waited on" : r.state === "delivered" ? "moved" : r.depositTx ? "sent" : "tried to move"} ${what}: ${r.state}${o.did === "move" ? ` (${o.plan.why})` : ""}${tail ? ` · ${tail}` : ""}`;
}
