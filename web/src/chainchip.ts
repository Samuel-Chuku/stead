// The chain a position, rescue or recording is on, as one chip used everywhere: filled in the
// chain's own colour on mainnet (real funds), outlined in it on a testnet, hatched for the local
// fork. A chain is named from the registry (stewards/src/chains.ts), so a new market's chain
// (Arbitrum, then Optimism) gets its chip by being added there and here.
import { CHAINS, chainByKey, type ChainInfo, type ChainKey } from "../../stewards/src/chains";
import { icon, type IconName } from "./icons";

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The chain's colour family (a testnet shares its mainnet's colour). */
const FAMILY: Partial<Record<ChainKey, string>> = {
  ethereum: "ethereum",
  sepolia: "ethereum",
  base: "base",
  "base-sepolia": "base",
  arbitrum: "arbitrum",
  "arbitrum-sepolia": "arbitrum",
  near: "near",
  "near-testnet": "near",
  fork: "fork",
};

/** A chain from its key ("base"), its name ("Base", "local fork") or an evidence label ("near-mainnet"). */
export function chainOf(k: string | null | undefined): ChainInfo | undefined {
  if (!k) return undefined;
  const s = k.trim();
  if (s === "near-mainnet") return chainByKey("near");
  return chainByKey(s as ChainKey) ?? CHAINS.find((c) => c.name.toLowerCase() === s.toLowerCase());
}

/** The chain chip. `label` replaces the chain's name (e.g. "Base mainnet"). */
export function chainChip(k: string | null | undefined, o: { label?: string } = {}): string {
  const c = chainOf(k);
  if (!c) return k ? `<span class="st-chain">${esc(k)}</span>` : "";
  const fork = c.key === "fork";
  const test = c.testnet && !fork;
  const fam = FAMILY[c.key] ?? "other";
  const label = o.label ?? (fork ? "Local fork" : c.name);
  const title = fork ? "Local fork, unverified" : `${c.name}${test ? " (testnet)" : c.key === "near" ? "" : " mainnet, real funds"}`;
  return `<span class="st-chain st-chain--${fam}${test ? " is-test" : ""}${fork ? " is-fork" : ""}" title="${esc(title)}">${fork ? "" : icon(c.icon as IconName, 11)}<span>${esc(label)}</span></span>`;
}

/** "Base mainnet" / "Ethereum mainnet" / "Sepolia" / "Base Sepolia": for menus that can't hold a chip. */
export function chainHeading(k: string | null | undefined): string {
  const c = chainOf(k);
  if (!c) return k ?? "";
  if (c.key === "fork") return "Local fork";
  return c.testnet ? c.name : `${c.name} mainnet`;
}

/** Where live rescues run right now, at a glance: real-funds chains, then testnets. */
export const LIVE_RESCUE_CHAINS = { real: ["ethereum", "base", "arbitrum"], test: ["sepolia", "base-sepolia", "arbitrum-sepolia"] } as const;

/** The chains as a cluster of icon tiles (filled on mainnet, outlined on a testnet), each named
 *  underneath, so the chains can be read without the sentence beside them. */
export function chainCluster(o: { real?: readonly string[]; test?: readonly string[]; label?: string } = {}): string {
  const real = o.real ?? LIVE_RESCUE_CHAINS.real;
  const test = o.test ?? LIVE_RESCUE_CHAINS.test;
  const tile = (k: string) => {
    const c = chainOf(k);
    if (!c) return "";
    const fam = FAMILY[c.key] ?? "other";
    return `<li class="st-cluster-tile st-chain--${fam}${c.testnet ? " is-test" : ""}" title="${esc(`${c.name}${c.testnet ? " (testnet)" : " mainnet, real funds"}`)}"><span class="st-cluster-icon">${icon(c.icon as IconName, 22)}</span><span class="st-cluster-name">${esc(c.name)}</span></li>`;
  };
  const group = (title: string, ks: readonly string[]) => (ks.length ? `<div class="st-cluster-group"><span class="st-label">${title}</span><ul class="st-cluster-tiles" role="list">${ks.map(tile).join("")}</ul></div>` : "");
  return `<div class="st-cluster" role="group" aria-label="${esc(o.label ?? "Chains with live rescues")}">${group("REAL FUNDS", real)}${group("TESTNET", test)}</div>`;
}
