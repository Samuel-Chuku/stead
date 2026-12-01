// The board's control bar, as data: which recordings the Watch menu lists and in what groups, and
// the one network/market chip for the recording on screen. Pure (tested in stewards/tests).
import type { RescueLog } from "../../../stewards/src/rescuelog";
import { chainByKey } from "../../../stewards/src/chains";
import { chainHeading, chainOf } from "../chainchip";
import type { RecordingSummary } from "../../../stewards/src/recsummary";

/** A recording the board can replay. `chain` (the EVM chain it ran on) decides its group in the Watch menu. */
export type Recording = { id: string; label: string; url: string; net: "mainnet" | "testnet"; chain?: string } & Partial<RecordingSummary>;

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

// ── The replay picker (pure; tested in stewards/tests) ──

type Pickable = { id: string; net?: Recording["net"]; chain?: string } & Partial<RecordingSummary>;
/** A rescue that reached its ending: bought back or settled. Failed, uncovered and expired ones are
 *  real too, and stay one filter away. */
export const completed = (r: Pickable) => r.outcome === "bought back" || r.outcome === "settled";
export const realFunds = (r: Pickable) => chainOf(recordingChain(r))?.testnet === false;
/** The chain's family ("arbitrum" for Arbitrum and Arbitrum Sepolia). */
const family = (k: string) => k.replace(/-sepolia$/, "").replace(/^sepolia$/, "ethereum");

export type Preset = "biggest" | "latest" | "pooled" | "settled" | "arbitrum";
export const PRESETS: { id: Preset; label: string }[] = [
  { id: "biggest", label: "BIGGEST" },
  { id: "latest", label: "LATEST" },
  { id: "pooled", label: "POOLED" },
  { id: "settled", label: "SETTLED" },
  { id: "arbitrum", label: "ON ARBITRUM" },
];
export type PickerState = { preset: Preset; chain: string | null; incomplete: boolean };
export const PICKER_START: PickerState = { preset: "biggest", chain: null, incomplete: false };

/** Real funds before testnets; then by size, newest first on a tie. */
const bySize = (a: Pickable, b: Pickable) => Number(realFunds(b)) - Number(realFunds(a)) || (b.topupUsd ?? -1) - (a.topupUsd ?? -1) || (b.openedAtMs ?? 0) - (a.openedAtMs ?? 0);
const byDate = (a: Pickable, b: Pickable) => (b.openedAtMs ?? 0) - (a.openedAtMs ?? 0);

/** The rows the picker lists for its state. */
export function pickerRows<T extends Pickable>(list: T[], st: PickerState): T[] {
  let rows = list.filter((r) => st.incomplete || completed(r));
  if (st.chain) rows = rows.filter((r) => recordingChain(r) === st.chain);
  if (st.preset === "pooled") rows = rows.filter((r) => (r.stewards?.length ?? 0) > 1);
  if (st.preset === "settled") rows = rows.filter((r) => r.outcome === "settled");
  if (st.preset === "arbitrum") rows = rows.filter((r) => family(recordingChain(r)) === "arbitrum");
  return [...rows].sort(st.preset === "latest" ? byDate : bySize);
}

/** How many rescues each chain has under the picker's other filters (the chain buttons' counts). */
export function chainCounts(list: Pickable[], st: PickerState): Map<string, number> {
  const m = new Map<string, number>();
  for (const r of pickerRows(list, { ...st, chain: null })) m.set(recordingChain(r), (m.get(recordingChain(r)) ?? 0) + 1);
  return m;
}

/** What the replay opens on: the largest completed real-funds rescue (top-up in $ at its opening
 *  price), the newest on a tie; `fallback` when no recording carries a size yet. */
export function biggestRescue(list: Pickable[], fallback: string): string {
  const best = list.filter((r) => realFunds(r) && completed(r) && r.topupUsd != null).sort(bySize)[0];
  return best?.id ?? fallback;
}

/** The rescue to offer when a replay ends: the next one in the default order (largest first), wrapping. */
export function nextRescue<T extends Pickable>(list: T[], current: string): T | null {
  const order = pickerRows(list, PICKER_START);
  if (!order.length) return null;
  const i = order.findIndex((r) => r.id === current);
  const n = order[(i + 1) % order.length];
  return n.id === current ? null : n;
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
