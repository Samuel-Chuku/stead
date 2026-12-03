// REPLAY's rescue picker: a WATCH button naming the recording on screen, opening one dialog with
// presets (biggest, latest, pooled, settled, on Arbitrum), the chains as buttons with their counts,
// and a row per recorded rescue (chain, outcome, winners, top-up in $, premiums, date). The rules
// (filters, order, the default) are pure and live in ./controls.
import { chainChip, chainHeading } from "../chainchip";
import { icon } from "../icons";
import { tileHtml } from "./model";
import { chainCounts, completed, PICKER_START, pickerRows, PRESETS, realFunds, recordingChain, type PickerState, type Preset } from "./controls";
import type { ReplayChoice } from "./view";
import type { StewardId } from "../../../stewards/src/rescuelog";

const REAL = ["ethereum", "base", "arbitrum"];
const TEST = ["sepolia", "base-sepolia", "arbitrum-sepolia"];
// kept while the page is open: picking a rescue remounts the board, the picker reopens as it was
let state: PickerState = { ...PICKER_START };

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const title = (r: ReplayChoice) => r.label.split(" · ")[0];
const tile = (s: StewardId) => tileHtml(s, 22, { title: true });
const usd = (n: number) => "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const day = (ms: number) => (ms ? new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" }) : "");
const bpsText = (b: [number, number] | null | undefined) => (!b ? "" : b[0] === b[1] ? `${b[0]} bps` : `${b[0]}–${b[1]} bps`);

/** The button in the annunciator: what's on screen, and that it opens the list. */
export function pickerButton(list: ReplayChoice[], current: string | undefined): string {
  const r = list.find((x) => x.id === current);
  const where = r ? chainHeading(recordingChain(r)) : "";
  return `<button type="button" class="st-secondary st-cut st-watch-btn" data-picker-open aria-haspopup="dialog" title="Pick another recorded rescue">
    <span class="st-select-label">WATCH</span><span class="st-watch-now">${r ? `${esc(title(r))}${where ? ` · ${esc(where)}` : ""}` : "Pick a rescue"}</span><span class="st-watch-change">${icon("menu", 14)}CHANGE</span></button>`;
}

export function mountPicker(root: HTMLElement, list: ReplayChoice[], current: string | undefined, onPick?: (id: string) => void) {
  const btn = root.querySelector<HTMLButtonElement>("[data-picker-open]");
  if (!btn) return;
  const d = document.createElement("dialog");
  d.className = "st-picker";
  d.setAttribute("aria-labelledby", "st-picker-title");
  root.appendChild(d);

  const row = (r: ReplayChoice) => {
    const steps = (r.stewards ?? []) as StewardId[];
    return `<li><button type="button" class="st-picker-row" data-pick="${esc(r.id)}"${r.id === current ? ' aria-current="true"' : ""}>
      <span class="st-picker-chain">${chainChip(recordingChain(r))}</span>
      <span class="st-picker-name"><strong>${esc(title(r))}</strong><span class="st-picker-out${completed(r) ? "" : " is-incomplete"}">${esc(r.outcome || "recorded")}</span></span>
      <span class="st-picker-tiles"${steps.length ? ` aria-label="Won by ${steps.join(", ")}"` : ""}>${steps.map(tile).join("") || (r.stewards ? '<span class="st-picker-none">no winners</span>' : "")}</span>
      <span class="st-picker-fig"><span class="st-num">${r.topupUsd != null ? usd(r.topupUsd) : "—"}</span><span class="st-picker-sub">${esc([bpsText(r.bps), realFunds(r) ? "" : "test funds"].filter(Boolean).join(" · "))}</span></span>
      <span class="st-picker-day">${esc(day(r.openedAtMs ?? 0))}</span>
    </button></li>`;
  };
  const chainBtn = (k: string, n: number) =>
    `<button type="button" class="st-picker-chainbtn" data-chain="${k}" aria-pressed="${state.chain === k}"${n ? "" : " disabled"}>${chainChip(k)}<span class="st-picker-count">${n}</span></button>`;

  function paint() {
    const counts = chainCounts(list, state);
    const rows = pickerRows(list, state);
    d.innerHTML = `
      <div class="st-picker-head">
        <div><div class="st-label">RECORDED RESCUES · ${list.length}</div><h2 class="st-panel-title" id="st-picker-title">Pick a rescue to watch</h2></div>
        <button type="button" class="st-icon-btn" data-picker-close aria-label="Close">${icon("close", 16)}</button>
      </div>
      <div class="st-seg st-picker-presets" role="group" aria-label="Order and filter">${PRESETS.map((p) => `<button type="button" data-preset="${p.id}" aria-pressed="${state.preset === p.id}">${p.label}</button>`).join("")}</div>
      <div class="st-picker-chains">
        <div class="st-picker-group" role="group" aria-label="Real funds chains"><span class="st-label">REAL FUNDS</span>${REAL.map((k) => chainBtn(k, counts.get(k) ?? 0)).join("")}</div>
        <div class="st-picker-group" role="group" aria-label="Testnet chains"><span class="st-label">TESTNET</span>${TEST.map((k) => chainBtn(k, counts.get(k) ?? 0)).join("")}</div>
      </div>
      <label class="st-picker-incl"><input type="checkbox" data-incomplete${state.incomplete ? " checked" : ""}> Include rescues that didn't complete (failed, uncovered)</label>
      ${rows.length ? `<ul class="st-picker-list" role="list">${rows.map(row).join("")}</ul>` : `<p class="st-empty">No recorded rescue matches. Clear the chain or the preset to see the others.</p>`}`;
  }

  btn.addEventListener("click", () => {
    paint();
    d.showModal();
    (d.querySelector<HTMLElement>('[aria-current="true"]') ?? d.querySelector<HTMLElement>("[data-pick]"))?.focus();
  });
  d.addEventListener("click", (e) => {
    const el = e.target as HTMLElement;
    if (el === d || el.closest("[data-picker-close]")) return void d.close();
    const pick = el.closest<HTMLElement>("[data-pick]");
    if (pick) {
      d.close();
      if (pick.dataset.pick !== current) onPick?.(pick.dataset.pick!);
      return;
    }
    const pre = el.closest<HTMLElement>("[data-preset]");
    if (pre) {
      state = { ...state, preset: pre.dataset.preset as Preset };
      return paint();
    }
    const ch = el.closest<HTMLButtonElement>("[data-chain]");
    if (ch && !ch.disabled) {
      state = { ...state, chain: state.chain === ch.dataset.chain ? null : ch.dataset.chain! };
      return paint();
    }
  });
  d.addEventListener("change", (e) => {
    if ((e.target as HTMLElement).matches("[data-incomplete]")) {
      state = { ...state, incomplete: (e.target as HTMLInputElement).checked };
      paint();
    }
  });
}
