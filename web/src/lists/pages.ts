// The list pages: Overview, Positions, Rescues, Claims, Stewards. Every row is the contracts' own
// record (stewards/src/records.ts), read live through the feed (re-read every 2 minutes), else the
// snapshot shipped with the site, and the page says which it shows and when it was read.
// Calm by design: each item is one line with a few essentials and opens for the rest; ten items a
// page; one dropdown for the chain.
import { chainChip } from "../chainchip";
import type { ClaimRow, PositionRow, Records, RescueRow, StewardRow } from "../../../stewards/src/records";
import type { HouseId } from "../../../stewards/src/rescuelog";
import { fmtAmt, nameOf, RISK, RISK_WORD, STEWARD_ORDER, tileHtml } from "../board/model";
import { crown } from "../crown";
import { icon, type IconName } from "../icons";
import { CHAINS, EXPLORER_HOSTS } from "../../../stewards/src/chains";
import { posFlowDialogHtml, protectionsHtml, wireProtections } from "./posflow";
import { chooseNet, listNet, loadMainnetRecords, MAINNET_NOTE, readStoredNet, type ListNet } from "./mainnet";
import { ago } from "../time";

export type ListRoute = "overview" | "positions" | "rescues" | "claims" | "stewards";
/** Rescues with a published recording (their own page with timeline, chart and proofs). */
export type Recorded = { id: string; contract: string; rescueId: number };
/** Items a page: ten on a desktop, six on a phone. */
export const PAGE_SIZE = 10;
export const PAGE_SIZE_PHONE = 6;
export const pageSize = () => (typeof matchMedia === "function" && matchMedia("(max-width: 620px)").matches ? PAGE_SIZE_PHONE : PAGE_SIZE);

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const usd = (n: number | null) => (n === null ? "—" : "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
/** Amounts for reading: two decimals from 1 up, else up to 6 significant decimals. Exact values sit in the details. */
const amt = fmtAmt;
const shortC = (c: string) => (c.startsWith("sepolia-demo") ? "sepolia-demo" : c.split(".")[0]);
const isSteward = (s: string): s is HouseId => (STEWARD_ORDER as string[]).includes(s);
const tile = (s: string, size = 22) => (s ? tileHtml(s, size) : "");

/** A state as a dot and a word (amber only while money is exposed). */
const STATE: Record<string, [string, "open" | "done" | "bad" | "quiet"]> = {
  auction: ["Auction", "open"],
  top_up_pending: ["Top-up", "open"],
  open: ["Claim open", "open"],
  settling: ["Settling", "open"],
  bought_back: ["Bought back", "done"],
  settled: ["Settled", "done"],
  failed: ["Failed", "bad"],
  "in rescue": ["In rescue", "open"],
  "below trigger": ["Below trigger", "open"],
  protected: ["Protected", "done"],
  "no reading": ["No reading yet", "quiet"],
  empty: ["Empty", "quiet"],
  "window ended": ["Window ended", "open"],
};
export const state = (s: string) => {
  const [t, k] = STATE[s] ?? [s, "quiet"];
  return `<span class="st-state st-state--${k}"><span class="st-state-dot" aria-hidden="true"></span>${t}</span>`;
};

// ── data ──

const feedUrl = () =>
  (import.meta as any).env?.VITE_LIVE_FEED ?? (/^(localhost|127\.0\.0\.1)$/.test(location.hostname) ? "http://127.0.0.1:8788" : "https://live.usestead.xyz");
let cache: { rec: Records; live: boolean; at: number } | null = null;
export async function loadRecords(): Promise<{ rec: Records; live: boolean }> {
  if (cache && Date.now() - cache.at < 60_000) return cache;
  try {
    const r = await fetch(`${feedUrl()}/records.json`, { signal: AbortSignal.timeout(6000), cache: "no-store" });
    if (r.ok) {
      cache = { rec: await r.json(), live: true, at: Date.now() };
      return cache;
    }
  } catch {
    /* fall back to the snapshot */
  }
  const r = await fetch("/records.json");
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  cache = { rec: await r.json(), live: false, at: Date.now() };
  return cache;
}

/** Rows shown by the chain filter: the real chains by default; local fork runs only when asked. */
export function byChain<T extends { chain: string }>(rows: T[], chain: "real" | "fork" | "all"): T[] {
  return chain === "all" ? rows : rows.filter((r) => (chain === "fork" ? r.chain === "local fork" : r.chain !== "local fork"));
}
/** One page of rows (0-based), and how many pages there are. */
export function pageOf<T>(rows: T[], page: number, size = PAGE_SIZE): { rows: T[]; page: number; pages: number } {
  const pages = Math.max(1, Math.ceil(rows.length / size));
  const p = Math.min(Math.max(0, page), pages - 1);
  return { rows: rows.slice(p * size, p * size + size), page: p, pages };
}

// ── page parts ──

export function head(label: string, title: string, sub: string, live: boolean, generated: string) {
  return `<header class="st-list-head">
      <div class="st-label">${label}</div>
      <h1 class="st-page-title">${title}</h1>
      <p class="st-list-sub">${sub}</p>
      <p class="st-list-src">${live ? `<span class="st-live-dot" aria-hidden="true"></span>Read from the contracts ${ago(Date.parse(generated))}` : `Snapshot of the contracts from ${ago(Date.parse(generated))}`}</p>
    </header>`;
}
/** A chain's value in the filter and on its rows ("base", "base-sepolia", "local-fork"). */
const chainSlug = (name: string) => name.toLowerCase().replace(/\s+/g, "-");
/** The chain filter: every chain the rows are on, real chains first; shown when there is a choice. */
const chainSelect = (rows: { chain: string }[]) => {
  const names = [...new Set(rows.map((r) => r.chain))];
  if (names.length < 2) return "";
  const n = (name: string) => rows.filter((r) => r.chain === name).length;
  const real = names.filter((x) => x !== "local fork").sort((a, b) => n(b) - n(a));
  const fork = names.includes("local fork");
  return `<label class="st-select"><span class="st-select-label">Chain</span><select data-chain-select>
        <option value="real">${fork ? "Every real chain" : "Every chain"} (${rows.length - (fork ? n("local fork") : 0)})</option>
        ${real.map((x) => `<option value="${chainSlug(x)}">${x} (${n(x)})</option>`).join("")}
        ${fork ? `<option value="local-fork">Local fork, unverified (${n("local fork")})</option><option value="all">All (${rows.length})</option>` : ""}
      </select></label>`;
};
/** One item: a summary line of cells that opens to a details list. */
/** `group` is what the page's dropdown filters on ("real" / "fork" by default, from the chain). */
/** `href`: clicking the row opens this page (the caret still opens the details). */
/** `extra`: more inside the opened item, after its details (a position's protections). */
export type Item = { chain: string; group?: string; cells: string[]; details: [string, string][]; href?: string; extra?: string };
const itemHtml = (it: Item) => `
    <li data-chain="${it.group ?? chainSlug(it.chain)}"${it.href ? ` data-href="${it.href}"` : ""}><details class="st-item">
      <summary>${it.cells.map((c) => `<span class="st-item-cell">${c}</span>`).join("")}<span class="st-item-caret" aria-hidden="true"></span></summary>
      <dl class="st-item-details">${it.details.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join("")}</dl>${it.extra ?? ""}
    </details></li>`;
export const list = (cls: string, cols: string[], items: Item[], empty: string, paged = true) => `
    <div class="st-items-head ${cls}" aria-hidden="true">${cols.map((c) => `<span>${c}</span>`).join("")}<span></span></div>
    <ul class="st-items ${cls}" data-items>${items.map(itemHtml).join("")}</ul>
    <p class="st-empty" data-items-empty hidden>${empty}</p>
    ${paged ? `<div class="st-pager" data-pager><button type="button" class="st-secondary st-cut" data-page="prev">Previous</button><span class="st-pager-pos" data-page-pos></span><button type="button" class="st-secondary st-cut" data-page="next">Next</button></div>` : ""}`;

// ── positions ──

function hfShort(p: PositionRow) {
  if (p.hf === null) return `<span class="st-quiet">—</span>`;
  return `<span class="st-num st-item-big${p.hf < 1.15 ? " is-below" : ""}">${p.hf.toFixed(2)}</span>`;
}
const markOf = (p: PositionRow) => (p.chain === "local fork" ? "reported, local fork (unverified)" : p.hfSource === "verified" ? "proven (OutLayer)" : `reported by ${esc(p.hfSource ?? "")}`);
const positionItem = (p: PositionRow, rescues: RescueRow[]): Item => ({
  chain: p.chain,
  extra: protectionsHtml(rescues, p),
  cells: [`<span class="st-num">#${p.id}</span>`, `<span class="st-item-main">${esc(p.pair)}</span><span class="st-item-sub">${esc(p.owner)}</span>`, `<span class="st-item-chain">${chainTag(p.chain)}</span>`, hfShort(p), state(p.status)],
  details: [
    ["Health factor", p.hf === null ? (p.status === "no reading" ? "no reading yet" : "no debt at the last reading") : `${p.hf.toFixed(4)}, ${markOf(p)}`],
    ["Last reading", p.hfBlock ? `block ${p.hfBlock.toLocaleString("en-US")}${p.hfAtMs ? `, ${ago(p.hfAtMs)}` : ""}` : "—"],
    ["Collateral", usd(p.collateralUsd)],
    ["Debt", usd(p.debtUsd)],
    ["Chain", chainTag(p.chain)],
    ["Contract", contractCell(p.contract)],
    ...(p.openRescues.length ? ([["Open rescue", p.openRescues.map((r) => `#${r}`).join(", ") + ` · <a class="st-textlink" href="#/live">Watch live</a>`]] as [string, string][]) : []),
  ],
});
function positionsPage(rec: Records, live: boolean) {
  return `<section class="st-panel st-sect st-list" data-list>
    ${head("POSITIONS", "Protected positions", "Every position registered with a Stead contract and its last health reading. An auction opens when a proven reading falls below 1.15.", live, rec.generated)}
    <div class="st-list-tools">${chainSelect(rec.positions)}</div>
    ${list("st-items--positions", ["POSITION", "MARKET", "CHAIN", "HEALTH", "STATUS"], rec.positions.map((p) => positionItem(p, rec.rescues)), "No position on this chain.")}
  </section>${posFlowDialogHtml()}`;
}

// ── rescues ──

/** The two lowest premiums as tiles, then "+N more": the rest is one click away. */
export function winnersShort(winners: RescueRow["winners"], range: string): string {
  const byBps = [...winners].sort((a, b) => a.bps - b.bps);
  const more = byBps.length - 2;
  return `<span class="st-item-tiles">${byBps.slice(0, 2).map((w) => `<span title="${esc(w.steward)}, ${w.bps} bps">${tile(w.steward)}</span>`).join("")}${more > 0 ? `<span class="st-item-more">+${more} more</span>` : ""}</span><span class="st-item-sub">${range}</span>`;
}
/** A recorded rescue's page; a mainnet recording plays on the live board (real funds). */
export const pageHref = (contract: string, id: number) =>
  contract.endsWith(".near") ? `?replay=mainnet-${id}#/live` : `?rescue=${contract === "steadfi.testnet" ? "steadfi" : contract.split(".")[0]}:${id}#/rescues`;
/** A mainnet contract links to NearBlocks; testnet ones stay plain. */
const contractCell = (c: string) => (c.endsWith(".near") ? ext(`https://nearblocks.io/address/${c}`, `<span class="st-mono">${esc(c)}</span>`) : `<span class="st-mono">${esc(c)}</span>`);
/** A record's chain, with its mark: "Base", "Ethereum", "Sepolia"… (the local fork has no mark). */
const chainTag = (name: string) => chainChip(name);
/** The explorer a link goes to, named from its host (chains.ts), e.g. "Basescan". */
const explorerOf = (url: string | undefined) => {
  try {
    return url ? EXPLORER_HOSTS[new URL(url).hostname] ?? "the explorer" : "the explorer";
  } catch {
    return "the explorer";
  }
};
const ext = (url: string | undefined, label: string) => (url ? `<a class="st-textlink st-extlink" href="${url}" target="_blank" rel="noopener">${label}${icon("external", 12)}</a>` : "");
function rescueItem(r: RescueRow, recorded: Recorded[]): Item {
  const page = r.recorded || recorded.some((x) => x.contract === r.contract && x.rescueId === r.id) ? pageHref(r.contract, r.id) : null;
  const open = ["auction", "top_up_pending", "open", "settling"].includes(r.state);
  const bps = r.winners.map((w) => w.bps);
  const range = bps.length ? (Math.min(...bps) === Math.max(...bps) ? `${bps[0]} bps` : `${Math.min(...bps)}–${Math.max(...bps)} bps`) : r.state === "auction" ? "bidding" : "no winner";
  return {
    chain: r.chain,
    href: page ?? undefined,
    cells: [
      `<span class="st-num">#${r.id}</span><span class="st-item-sub">${ago(r.openedAtMs)}</span>`,
      `<span class="st-item-main">${amt(r.topUp)} ${esc(r.asset)}</span><span class="st-item-sub">${usd(r.topUpUsd)}</span>`,
      `<span class="st-item-chain">${chainTag(r.chain)}</span>`,
      winnersShort(r.winners, range),
      state(r.state),
    ],
    details: [
      ["Opened", ago(r.openedAtMs)],
      ["Position", `#${r.positionId} · ${esc(r.pair)} on ${esc(r.chain)}${r.chain === "local fork" ? " (unverified)" : ""}`],
      ["Top-up", `${r.topUp} ${esc(r.asset)}, ${usd(r.topUpUsd)} at the trigger price`],
      ["Bids", `${r.bids} · premium cap ${r.capBps.toLocaleString("en-US")} bps (below Aave's liquidation penalty)`],
      ["Winners", r.winners.length ? [...r.winners].sort((a, b) => a.bps - b.bps).map((w) => `<span class="st-item-winner">${tile(w.steward)} ${esc(w.steward)} ${crown(w.steward, [["Premium", `${w.bps} bps`], ["Share", `${amt(w.share)} ${esc(r.asset)}`]], 13)}</span>`).join("") : "—"],
      ["Premiums", usd(r.premiumUsd)],
      ["Contract", contractCell(r.contract)],
      ...(page && r.contract.endsWith(".near") ? ([["The whole story", `<a class="st-textlink" href="${page}">Replay rescue #${r.id}</a> on the live board, every event linked to NearBlocks or the chain's explorer`]] as [string, string][]) : page ? ([["The whole story", `<a class="st-textlink" href="${page}">Open rescue #${r.id}</a>: every step from the trigger to the end, each linked to its transaction`]] as [string, string][]) : r.contract.endsWith(".near") && !open ? ([["The whole story", `<a class="st-textlink" href="#/mainnet">On mainnet</a> shows its full flow, read from the contract`]] as [string, string][]) : open ? ([["Live", `<a class="st-textlink" href="#/live">Watch it on the live board</a>`]] as [string, string][]) : ([["The whole story", "being recorded from the chains; it appears a few minutes after the rescue ends"]] as [string, string][])),
      ...(r.triggerUrl ? ([["Trigger", ext(r.triggerUrl, "The reading that opened the auction, on NearBlocks")]] as [string, string][]) : []),
    ],
  };
}
function rescuesPage(rec: Records, live: boolean, recorded: Recorded[]) {
  return `<section class="st-panel st-sect st-list" data-list>
    ${head("RESCUES", "Every rescue", "Each auction a Stead contract opened, newest first. Open one for its winners, premiums and links; recorded rescues have their own page.", live, rec.generated)}
    <div class="st-list-tools">${chainSelect(rec.rescues)}</div>
    ${list("st-items--rescues", ["RESCUE", "TOP-UP", "CHAIN", "WINNERS", "STATE"], rec.rescues.map((r) => rescueItem(r, recorded)), "No rescue on this chain.")}
  </section>`;
}

// ── claims ──

function claimsPage(rec: Records, live: boolean) {
  const chainOf = (c: ClaimRow) => rec.rescues.find((r) => r.contract === c.contract && r.id === c.rescueId)?.chain ?? "Sepolia";
  // a claim is minted in its rescue: the rescue's opening time dates it
  const openedOf = (c: ClaimRow) => rec.rescues.find((r) => r.contract === c.contract && r.id === c.rescueId)?.openedAtMs ?? null;
  const items = rec.claims.map((c): Item => {
    const st = c.status === "open" ? (c.expiresAtMs > Date.now() ? "open" : "window ended") : c.status;
    return {
      chain: chainOf(c),
      cells: [
        `<span class="st-item-main st-mono">${esc(c.token)}</span><span class="st-item-sub">rescue #${c.rescueId}${openedOf(c) ? ` · ${ago(openedOf(c)!)}` : ""}</span><span class="st-item-chain">${chainTag(chainOf(c))}</span>`,
        `<span class="st-item-who">${tile(c.owner)}${esc(c.owner)}</span>`,
        `<span class="st-item-main">${amt(c.owed)} ${esc(c.asset)}</span><span class="st-item-sub">${c.bps} bps</span>`,
        state(st),
      ],
      details: [
        ["Owed", `${amt(c.owed)} ${esc(c.asset)}: ${amt(c.share)} supplied + ${amt(c.premium)} premium`],
        ["Premium", `${c.bps} bps`],
        ["Rescue opened", openedOf(c) ? ago(openedOf(c)!) : "—"],
        ["Buy-back window", c.expiresAtMs > Date.now() ? `ends ${ago(c.expiresAtMs)}` : `ended ${ago(c.expiresAtMs)}`],
        ["Rescue", `<a class="st-textlink" href="${pageHref(c.contract, c.rescueId)}">Rescue #${c.rescueId}</a> on position ${c.positionId}`],
        ...(c.topupUrl || c.mintUrl || c.paidUrl
          ? ([["On chain", [ext(c.topupUrl, `Top-up on ${explorerOf(c.topupUrl)}`), ext(c.mintUrl, "Minted on NearBlocks"), ext(c.paidUrl, "Payout signed on NearBlocks"), ext(c.paidTransferUrl, `Payout transfer on ${explorerOf(c.paidTransferUrl)}`)].filter(Boolean).join("<br>")]] as [string, string][])
          : []),
        ["Contract", `<span class="st-mono">${esc(c.contract)}</span>`],
      ],
    };
  });
  return `<section class="st-panel st-sect st-list" data-list>
    ${head("CLAIMS", "Claims", "Each winning steward gets a claim (NEP-171), owed in units of the asset it supplied. The borrower buys it back within the window, or it settles at the oracle price.", live, rec.generated)}
    <div class="st-list-tools">${chainSelect(items)}</div>
    ${list("st-items--claims", ["CLAIM", "HOLDER", "OWED", "STATUS"], items, "No claim on this chain.")}
  </section>`;
}

// ── stewards ──

const STRATEGY: Record<HouseId, string> = {
  patient: "Bids late and prices thin margins higher.",
  hedged: "Hedges the asset it supplies on a perpetuals venue while its claim is open.",
  pool: "Joins coalitions with partial amounts when one steward can't cover the top-up.",
  deep: "Bids only on comfortable margins, at a low premium, for the full amount.",
  swift: "Bids first, at a fixed spread.",
};
/** /stewards.json from the feed: every registered steward's liveness (signed reports) and the
 *  capital read on chain from its home. Null when the feed doesn't answer (the page still lists). */
export type BoardSteward = {
  account: string; tag: "STEAD" | "SWARM" | "OUTSIDE"; contracts: string[]; removed: boolean;
  liveness: "live" | "silent" | "no reports"; lastReportAtMs: number | null;
  report: { strategy: string; settings: Record<string, number>; markets: number[]; ai: string; version: string; wallet?: string; moves?: BoardMove[] } | null;
  home: string | null; wallet?: string | null; hashChains?: Record<string, string>; capital: { chain: string; eth: string; asset?: string; units?: string; decimals?: number; weth?: string }[]; capitalAtMs: number | null;
};
/** A move between its own chains, as the steward reports it (each transaction links to its chain). */
export type BoardMove = { at: number; from: string; to: string; out: string; state: string; dep?: string; del?: string[]; ms?: number };
export async function loadBoard(): Promise<BoardSteward[] | null> {
  try {
    const r = await fetch(`${feedUrl()}/stewards.json`, { signal: AbortSignal.timeout(6000), cache: "no-store" });
    return r.ok ? ((await r.json()).stewards as BoardSteward[]) : null;
  } catch {
    return null;
  }
}
const LIVE_WORD: Record<BoardSteward["liveness"], [string, "done" | "quiet"]> = { live: ["Live", "done"], silent: ["Silent", "quiet"], "no reports": ["No reports", "quiet"] };
// `gone`: the feed answered and this account is on none of its contracts (it bid in a recorded rescue, then
// was removed or its contract stopped being followed)
const liveChip = (b: BoardSteward | undefined, gone = false) => {
  if (!b) return `<span class="st-state st-state--quiet"><span class="st-state-dot" aria-hidden="true"></span>${gone ? "Not registered" : "Not read"}</span>`;
  if (b.removed) return `<span class="st-state st-state--quiet"><span class="st-state-dot" aria-hidden="true"></span>Removed</span>`;
  const [t, k] = LIVE_WORD[b.liveness];
  return `<span class="st-state st-state--${k}"><span class="st-state-dot" aria-hidden="true"></span>${t}</span>`;
};
const eth = (wei: string) => (Number(BigInt(wei) / 10n ** 12n) / 1e6).toFixed(4);
const CHAIN_WORD: Record<string, string> = { "base-sepolia": "Base Sepolia", "arbitrum-sepolia": "Arbitrum Sepolia", sepolia: "Sepolia" };
/** A capital row's collateral: the asset and amount (an older feed answers with `weth` only). */
const held = (c: BoardSteward["capital"][number]) => ({ asset: c.asset ?? "WETH", units: c.units ?? c.weth ?? "0", decimals: c.decimals ?? 18 });
const tokenAmt = (units: string, decimals: number) => (Number(BigInt(units) / 10n ** BigInt(Math.max(0, decimals - 6))) / 1e6).toFixed(4);
/** The CAPITAL cell: ETH and WETH together as the main figure (both are the collateral of the WETH
 *  markets, 1:1), then one chip per chain in its colour with its amount, and any other collateral
 *  (LINK on Sepolia) as a chip of its own. "—" when the feed didn't answer. */
function capitalCell(b: BoardSteward | undefined): string {
  if (!b) return `<span class="st-item-main">—</span><span class="st-item-sub">not read</span>`;
  const per = new Map<string, bigint>();
  const other: { chain: string; text: string }[] = [];
  for (const c of b.capital) {
    const h = held(c);
    let v = BigInt(c.eth);
    if (h.asset === "WETH") v += BigInt(h.units);
    else if (h.units !== "0") other.push({ chain: c.chain, text: `${tokenAmt(h.units, h.decimals).replace(/\.?0+$/, "")} ${h.asset}` });
    if (v > 0n) per.set(c.chain, (per.get(c.chain) ?? 0n) + v);
  }
  const total = [...per.values()].reduce((x, y) => x + y, 0n);
  if (!total && !other.length) return `<span class="st-item-main">none</span><span class="st-item-sub">nothing at its home</span>`;
  const chips = [...[...per].map(([k, v]) => chainChip(k, { label: eth(v.toString()) })), ...other.map((o) => chainChip(o.chain, { label: o.text }))].join("");
  const last = b.report?.moves?.[0];
  const moved = last ? `<span class="st-item-sub st-capital-moved" title="${esc(MOVES_TIP)}">moved ${eth(last.out)} ETH to ${esc(CHAIN_WORD[moveChain(last.to)] ?? moveChain(last.to))} ${ago(last.at)}</span>` : "";
  return `<span class="st-item-main">${total ? `${eth(total.toString())} ETH` : other.map((o) => esc(o.text)).join(", ")}</span><span class="st-item-sub st-capital-chips">${chips}</span>${moved}`;
}
// a move's chain from its asset key ("base-sepolia:ETH"), and a link to a hash on its chain (0x: an EVM
// chain, else NEAR testnet)
const moveChain = (k: string) => k.split(":")[0];
const hashLink = (hash: string, evmChain: string) => {
  const c = hash.startsWith("0x") ? CHAINS.find((x) => x.key === evmChain) : CHAINS.find((x) => x.key === "near-testnet");
  const href = c?.explorer ? (c.id === null ? `https://${c.explorer.host}/txns/${hash}` : `https://${c.explorer.host}/tx/${hash}`) : null;
  return href ? `<a class="st-textlink st-extlink" href="${href}" target="_blank" rel="noopener"><span class="st-mono">${esc(hash.slice(0, 10))}…</span>${icon("external", 12)}</a>` : `<span class="st-mono">${esc(hash.slice(0, 10))}…</span>`;
};
const MOVE_WORD: Record<string, string> = { delivered: "delivered", deposited: "on its way", timeout: "waiting on delivery", refunded: "refunded to its source", failed: "failed" };
/** One move, in words: amount, from and to (as coloured chips), the outcome, and every transaction. */
function moveLine(m: BoardMove, on: Record<string, string> = {}): string {
  const from = moveChain(m.from), to = moveChain(m.to);
  // the venue lists every hash of the swap together: the NEAR settlement, the delivery, and any excess it
  // returned on the source chain. The feed finds each EVM hash's chain; one it hasn't found yet is taken
  // as the destination's
  const del = m.del ?? [];
  const near = del.filter((h) => !h.startsWith("0x"));
  const back = del.filter((h) => h.startsWith("0x") && on[h] === from);
  const arrived = del.filter((h) => h.startsWith("0x") && on[h] !== from);
  const parts = [
    m.dep ? `sent ${hashLink(m.dep, from)}` : "",
    near.length ? `swapped on NEAR ${near.map((h) => hashLink(h, to)).join(" ")}` : "",
    arrived.length ? `arrived ${arrived.map((h) => hashLink(h, on[h] || to)).join(" ")}` : "",
    back.length ? `excess returned on ${esc(CHAIN_WORD[from] ?? from)} ${back.map((h) => hashLink(h, from)).join(" ")}` : "",
  ].filter(Boolean);
  const dest = parts.join(" · ");
  return `<li class="st-move"><span class="st-move-what"><b>${eth(m.out)} ETH</b> ${chainChip(from)} to ${chainChip(to)}</span><span class="st-move-out">${esc(MOVE_WORD[m.state] ?? m.state)}${m.ms ? ` in ${Math.round(m.ms / 1000)} s` : ""} · ${ago(m.at)}</span><span class="st-move-txs">${dest}</span></li>`;
}
const MOVES_NOTE = "NEAR Intents · testnet via Tidepool";
const MOVES_TIP = "Tidepool: a community-run NEAR Intents testnet. One maker, custodial test bridges, test tokens only. Moves are reported by the steward; each transaction links to its chain.";
const AI_WORD: Record<string, string> = { off: "off: the strategy's planner bids alone", own: "on, its own model", "near-ai-signed": "on, NEAR AI with signed answers" };
function stewardsPage(rec: Records, live: boolean, board: BoardSteward[] | null) {
  const byAcct = new Map((board ?? []).map((b) => [b.account, b]));
  // every account the contracts list, plus any the board knows that has no record yet
  const rows: StewardRow[] = [...rec.stewards];
  for (const b of board ?? []) if (!rows.some((r) => r.account === b.account)) rows.push({ name: b.account, account: b.account, contracts: b.contracts, bids: 0, wins: 0, claimsOpen: 0, claimsTotal: 0, premiumUsd: 0, lastWinAtMs: null });
  const rank = (r: StewardRow) => ({ STEAD: 0, SWARM: 1, OUTSIDE: 2 })[byAcct.get(r.account)?.tag ?? (isSteward(r.name) ? "STEAD" : "OUTSIDE")];
  rows.sort((a, b) => rank(a) - rank(b) || b.wins - a.wins || a.account.localeCompare(b.account));
  const items = rows.map((s): Item => {
    const id = isSteward(s.name) ? s.name : null;
    const b = byAcct.get(s.account);
    const tag = b?.tag ?? (id ? "STEAD" : "OUTSIDE");
    const gone = !!board && !b;
    const strategy = b?.report?.strategy ?? id;
    const sub = id ? `risk appetite ${RISK_WORD[RISK[id]]}` : strategy ? `started as ${esc(strategy)}` : gone ? "no longer registered" : "registered steward";
    const capital = b?.capital.filter((c) => c.eth !== "0" || held(c).units !== "0") ?? [];
    return {
      chain: "Sepolia",
      group: tag.toLowerCase(),
      cells: [
        `<span class="st-item-who">${tile(s.name, 28)}<span><span class="st-item-main" title="${esc(s.account)}">${esc(nameOf(s.name))} <span class="st-steward-tag" data-tag="${tag}">${tag}</span></span><span class="st-item-sub">${sub}</span></span></span>`,
        liveChip(b, gone),
        `<span class="st-item-main">${s.wins} won</span><span class="st-item-sub">of ${s.bids} bids</span>`,
        capitalCell(b),
        `<span class="st-item-main">${usd(s.premiumUsd)}</span><span class="st-item-sub">premiums earned</span>`,
      ],
      details: [
        ...(id ? ([["Strategy", STRATEGY[id]]] as [string, string][]) : strategy ? ([["Strategy", `started as ${esc(strategy)}; its own settings below`]] as [string, string][]) : []),
        ...(b?.report ? ([["Settings", `<span class="st-mono">${esc(Object.entries(b.report.settings).map(([k, v]) => `${k} ${v}`).join(" · "))}</span>`], ["AI tuning", esc(AI_WORD[b.report.ai] ?? b.report.ai)], ["Version", `<span class="st-mono">${esc(b.report.version)}</span>`]] as [string, string][]) : []),
        ["Status", gone ? "no longer registered on the contracts this board follows: it bid in the rescues recorded here" : !b ? "the feed didn't answer" : b.removed ? "removed by the contract owner: no new bids; open claims still settle" : b.liveness === "live" ? `running: last signed report ${ago(b.lastReportAtMs!)}` : b.liveness === "silent" ? `no signed report since ${ago(b.lastReportAtMs!)}` : "registered; it has sent no signed report (an older version, or not running)"],
        ...(b?.report?.moves?.length ? ([[`Moves between chains <span class="st-quiet" title="${esc(MOVES_TIP)}">· ${MOVES_NOTE}</span>`, `<ol class="st-moves">${b.report.moves.map((m) => moveLine(m, b.hashChains)).join("")}</ol>`]] as [string, string][]) : []),
        ["Capital", !b ? "—" : capital.length ? capital.map((c) => { const h = held(c); return `${CHAIN_WORD[c.chain] ?? c.chain}: ${eth(c.eth)} ETH${h.units !== "0" ? ` + ${tokenAmt(h.units, h.decimals)} ${esc(h.asset)}` : ""}`; }).join("<br>") + (b.capitalAtMs ? `<br><span class="st-quiet">read on chain from its ${b.wallet ? "home and its own wallet" : "home"} ${ago(b.capitalAtMs)}</span>` : "") : "none on Base Sepolia, Arbitrum Sepolia or Sepolia"],
        ...(b?.home ? ([["Home address", `<span class="st-mono">${esc(b.home)}</span>`]] as [string, string][]) : []),
        ...(b?.wallet ? ([["Own wallet", `<span class="st-mono">${esc(b.wallet)}</span><br><span class="st-quiet">it also signs with its own EVM key (on the Sepolia contracts); this wallet's balances are added to its capital</span>`]] as [string, string][]) : []),
        ["Claims", `${s.claimsOpen} open, ${s.claimsTotal} in all`],
        ["Last win", s.lastWinAtMs ? ago(s.lastWinAtMs) : "none yet"],
        ["Account", `<span class="st-mono">${esc(s.account)}</span>`],
        ["Contracts", s.contracts.map((c) => `<span class="st-mono">${esc(c)}</span>`).join(", ")],
      ],
    };
  });
  const n = (t: string) => items.filter((i) => i.group === t).length;
  const filter = n("swarm") + n("outside") ? `<label class="st-select"><span class="st-select-label">Show</span><select data-chain-select>
        <option value="real">Every steward (${items.length})</option>
        <option value="stead">Stead's own (${n("stead")})</option>
        ${n("swarm") ? `<option value="swarm">The swarm (${n("swarm")})</option>` : ""}
        ${n("outside") ? `<option value="outside">Other accounts (${n("outside")})</option>` : ""}
      </select></label>` : "";
  return `<section class="st-panel st-sect st-list" data-list>
    ${head("STEWARDS", "Stewards", "Anyone can run a steward and bid. Stead's own example strategies are tagged STEAD; stewards started from this site are the SWARM. Live means a signed report in the last 10 minutes; capital is read on chain from each steward's home.", live, rec.generated)}
    <div class="st-list-tools">${filter}<a class="st-secondary st-cut st-secondary--link" href="#/run"><span class="cut-label">Run your own steward</span></a></div>
    ${list("st-items--stewards", ["STEWARD", "STATUS", "WON", "CAPITAL", "EARNED"], items, "No steward registered.", false)}
  </section>`;
}

// ── overview ──

function overviewPage(rec: Records, live: boolean, recorded: Recorded[]) {
  const real = byChain(rec.rescues, "real");
  const done = real.filter((r) => r.state === "bought_back" || r.state === "settled");
  const open = real.filter((r) => ["auction", "top_up_pending", "open", "settling"].includes(r.state));
  const pos = byChain(rec.positions, "real");
  const premiums = done.reduce((a, r) => a + r.premiumUsd, 0);
  const topups = done.reduce((a, r) => a + r.topUpUsd, 0);
  return `<section class="st-panel st-sect st-list">
    ${head("OVERVIEW", "Overview", "The testnet contracts on Sepolia, from their own records.", live, rec.generated)}
    <dl class="st-kpis">
      <div><dt>POSITIONS</dt><dd><span class="st-num">${pos.length}</span></dd><dd class="st-kpi-sub">${open.length ? `${open.length} in a rescue now` : "all above the trigger"}</dd></div>
      <div><dt>RESCUES</dt><dd><span class="st-num">${done.length}</span></dd><dd class="st-kpi-sub">${done.filter((r) => r.state === "bought_back").length} bought back, ${done.filter((r) => r.state === "settled").length} settled</dd></div>
      <div><dt>TOPPED UP</dt><dd><span class="st-num">${usd(Math.round(topups)).replace(/\.00$/, "")}</span></dd><dd class="st-kpi-sub">collateral, at trigger prices</dd></div>
      <div><dt>PREMIUMS</dt><dd><span class="st-num">${topups ? ((premiums / topups) * 100).toFixed(2) : "0"}%</span></dd><dd class="st-kpi-sub">of the top-ups, ${usd(premiums)}</dd></div>
    </dl>
  </section>
  <section class="st-panel st-sect st-list" data-list>
    <div class="st-sect-head"><div><div class="st-label">LATEST RESCUES</div><h2 class="st-panel-title">On Sepolia, newest first</h2></div><a class="st-textlink" href="#/rescues">Every rescue</a></div>
    ${list("st-items--rescues", ["RESCUE", "TOP-UP", "CHAIN", "WINNERS", "STATE"], real.slice(0, 5).map((r) => rescueItem(r, recorded)), "No rescue yet.", false)}
  </section>`;
}

/** The chain dropdown and the pager: ten visible items at a time. */
export function wire(root: HTMLElement, signal: AbortSignal) {
  // a row with a page opens it; its caret opens the details; opening one item closes the others
  root.addEventListener("click", (e) => {
    const t = e.target as HTMLElement;
    const summary = t.closest("summary");
    const li = summary?.closest<HTMLLIElement>("li[data-href]");
    if (!summary || !li || t.closest("a, button")) return;
    // the caret's end of the row (the last 56 px) opens the details instead
    if ((e as MouseEvent).clientX > summary.getBoundingClientRect().right - 56) return;
    e.preventDefault();
    location.href = li.dataset.href!;
  }, { signal });
  root.addEventListener("toggle", (e) => {
    const d = e.target as HTMLDetailsElement;
    if (!d.matches?.("details.st-item") || !d.open) return;
    for (const o of root.querySelectorAll<HTMLDetailsElement>("details.st-item[open]")) if (o !== d) o.open = false;
  }, { capture: true, signal });
  for (const sect of root.querySelectorAll<HTMLElement>("[data-list]")) {
    const items = [...sect.querySelectorAll<HTMLLIElement>("[data-items] > li")];
    const select = sect.querySelector<HTMLSelectElement>("[data-chain-select]");
    const pager = sect.querySelector<HTMLElement>("[data-pager]");
    let page = 0;
    const draw = () => {
      const chain = select?.value ?? "all";
      const match = items.filter((li) => chain === "all" || (chain === "real" ? li.dataset.chain !== "local-fork" : li.dataset.chain === chain));
      const size = pageSize();
      const p = pager ? pageOf(match, page, size) : { rows: match, page: 0, pages: 1 };
      page = p.page;
      const shown = new Set(p.rows);
      for (const li of items) li.hidden = !shown.has(li);
      sect.querySelector<HTMLElement>("[data-items-empty]")!.hidden = match.length > 0;
      if (pager) {
        pager.hidden = p.pages <= 1;
        sect.querySelector("[data-page-pos]")!.textContent = `${page * size + 1}–${page * size + p.rows.length} of ${match.length}`;
        sect.querySelector<HTMLButtonElement>('[data-page="prev"]')!.disabled = page === 0;
        sect.querySelector<HTMLButtonElement>('[data-page="next"]')!.disabled = page >= p.pages - 1;
      }
    };
    select?.addEventListener("change", () => {
      page = 0;
      draw();
    });
    pager?.addEventListener("click", (e) => {
      const b = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-page]");
      if (!b) return;
      page += b.dataset.page === "next" ? 1 : -1;
      draw();
      sect.scrollIntoView({ block: "start", behavior: "smooth" });
    });
    // crossing the phone width changes the page size: start again from the first page
    matchMedia("(max-width: 620px)").addEventListener("change", () => {
      page = 0;
      draw();
    }, { signal });
    draw();
  }
}

/** The Testnet · Mainnet switch above a list (Overview stays on the testnet contracts). */
export const netSwitch = (n: ListNet) => `<div class="st-seg st-seg--net" role="group" aria-label="Network">
    <button type="button" data-net="testnet" aria-pressed="${n === "testnet"}">TESTNET</button>
    <button type="button" data-net="mainnet" aria-pressed="${n === "mainnet"}">MAINNET</button>
  </div>`;

export function mountList(root: HTMLElement, route: ListRoute, recorded: Recorded[]): () => void {
  let gone = false;
  let stop = new AbortController();
  const switchable = route !== "overview";
  const draw = () => {
    const net: ListNet = switchable ? listNet(location.search, readStoredNet()) : "testnet";
    const bar = switchable ? `<div class="st-net-bar">${netSwitch(net)}${net === "mainnet" ? `<p class="st-net-note">${MAINNET_NOTE}</p>` : ""}</div>` : "";
    const bind = () =>
      root.querySelectorAll<HTMLButtonElement>("[data-net]").forEach((b) =>
        b.addEventListener("click", () => {
          if (b.dataset.net === net) return;
          chooseNet(b.dataset.net as ListNet);
          stop.abort();
          stop = new AbortController();
          draw();
        }),
      );
    root.innerHTML = `${bar}<section class="st-panel st-page" aria-busy="true"><div class="st-label">${route.toUpperCase()}</div><p class="st-empty">${net === "mainnet" ? "Reading app.usestead.near on NEAR mainnet, one record at a time…" : "Reading the contracts…"}</p></section>`;
    bind();
    const signal = stop.signal;
    const load = net === "mainnet" ? loadMainnetRecords(signal).then((rec) => ({ rec, live: true })) : loadRecords();
    // the Stewards board's liveness and capital (testnet; the mainnet list has none)
    const boardP = route === "stewards" && net !== "mainnet" ? loadBoard() : Promise.resolve(null);
    Promise.all([load, boardP]).then(
      ([{ rec, live }, board]) => {
        if (gone || signal.aborted) return;
        root.innerHTML =
          bar +
          (route === "positions" ? positionsPage(rec, live) : route === "rescues" ? rescuesPage(rec, live, recorded) : route === "claims" ? claimsPage(rec, live) : route === "stewards" ? stewardsPage(rec, live, board) : overviewPage(rec, live, recorded));
        bind();
        wire(root, signal);
        if (route === "positions") wireProtections(root, rec.rescues, signal);
      },
      (e) => {
        if (gone || signal.aborted) return;
        root.innerHTML =
          bar +
          (net === "mainnet"
            ? `<section class="st-error" role="alert"><h2>Mainnet records not loaded</h2><p>The public NEAR mainnet RPCs did not answer (${esc(String((e as Error).message))}). They rate-limit; wait a minute and switch again, or see <a class="st-textlink" href="#/mainnet">On mainnet</a>.</p></section>`
            : `<section class="st-error" role="alert"><h2>Records not loaded</h2><p>Neither the live feed nor the site's snapshot answered (${esc(String((e as Error).message))}). Reload the page to try again.</p></section>`);
        bind();
      },
    );
  };
  draw();
  return () => {
    gone = true;
    stop.abort();
  };
}
