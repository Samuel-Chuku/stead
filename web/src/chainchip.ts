// The chain a position, rescue or recording is on, as one chip used everywhere: filled in the
// chain's own colour on mainnet (real funds), outlined in it on a testnet, hatched for the local
// fork. A chain is named from the registry (stewards/src/chains.ts), so a new market's chain
// (Arbitrum next) gets its chip by being added there and here.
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
