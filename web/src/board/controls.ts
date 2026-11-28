// The board's control bar, as data: which recordings the Watch menu lists and in what groups, and
// the one network/market chip for the recording on screen. Pure (tested in stewards/tests).
import type { RescueLog } from "../../../stewards/src/rescuelog";
import { chainByKey } from "../../../stewards/src/chains";
import { chainHeading, chainOf } from "../chainchip";

/** A recording the board can replay. `chain` (the EVM chain it ran on) decides its group in the Watch menu. */
export type Recording = { id: string; label: string; url: string; net: "mainnet" | "testnet"; chain?: string };

/** A recording's chain: its own, else what its network meant before recordings named one
 *  (mainnet: Ethereum, testnet: Sepolia). */
export const recordingChain = (r: { net?: Recording["net"]; chain?: string }) => r.chain || ((r.net ?? "testnet") === "mainnet" ? "ethereum" : "sepolia");

/** Watch menu groups, one per chain: real funds first, then testnets, each group in its own order. */
export function replayGroups<T extends { net?: Recording["net"]; chain?: string }>(list: T[]): { label: string; items: T[] }[] {
  const keys = [...new Set(list.map((r) => chainOf(recordingChain(r))?.key ?? recordingChain(r)))];
  const real = (k: string) => chainOf(k)?.testnet === false;
  const order = [...keys.filter(real), ...keys.filter((k) => !real(k))];
  return order.map((k) => ({
    label: real(k) ? `${chainHeading(k)} · real funds` : chainHeading(k),
    items: list.filter((r) => (chainOf(recordingChain(r))?.key ?? recordingChain(r)) === k),
  }));
}

/** The single chip naming where the recording on screen ran. */
export function marketChip(log: Pick<RescueLog, "evmChain" | "market">): string {
  const m = log.market;
  if (log.evmChain === "fork") return `LOCAL FORK · MARKET ${m.id} · ${m.collateral}/${m.debt}`;
  const c = chainByKey(log.evmChain);
  if (c && !c.testnet) return `${c.name.toUpperCase()} MAINNET · ${m.collateral}/${m.debt}`;
  return `${(c?.name ?? "Sepolia").toUpperCase()} · MARKET ${m.id} · ${m.collateral}/${m.debt}`;
}

/** The EVM chain's name in journal lines ("Sepolia block 123", "Ethereum block 123"). */
export const evmName = (evmChain: string) => (evmChain === "fork" ? "Fork" : chainByKey(evmChain)?.name ?? "Sepolia");
/** Real funds: the recording ran on a mainnet EVM chain. */
export const isMainnetChain = (evmChain: string) => chainByKey(evmChain)?.testnet === false;
/** Evidence on an EVM chain (not NEAR), and the explorer its link opens. */
export const isEvmEvidence = (chain: string) => chain !== "fork" && !!chainByKey(chain)?.id;
export const explorerLabel = (chain: string) => (isEvmEvidence(chain) ? chainByKey(chain)!.explorer!.label : "NearBlocks");

/** The flip clock's four digits (MMSS) for whole seconds left; 99:59 at most. */
export function clockDigits(sec: number): string {
  const t = Math.max(0, Math.min(5999, Math.floor(sec)));
  return String(Math.floor(t / 60)).padStart(2, "0") + String(t % 60).padStart(2, "0");
}
