// Stead front end: the app shell (sidebar, mobile drawer, theme switch) and hash routes.
// Pages fill the content column; the shell holds no data of its own.
import { chainChip } from "./chainchip";
import { loadingHtml, loadingStep } from "./loading";
import { icon, logo, type IconName } from "./icons";
import { startAgoTicker } from "./time";
import { mountReplay } from "./board/player";
import { mountLive } from "./board/live";
import type { BoardMode } from "./board/view";
import { biggestRescue, type Recording } from "./board/controls";
import { mountProofs, mountRescue } from "./rescue/page";
import { chooseNet, listNet, MAINNET_NOTE, readStoredNet } from "./lists/mainnet";
import { netSwitch } from "./lists/pages";
import { mountHome } from "./home/page";
import { loadRecords, mountList } from "./lists/pages";
import { mountMainnet } from "./mainnet/page";
import { mountHow } from "./how/page";
import { bindCrowns } from "./crown";
import { feedRecordings } from "./own/flowlinks";
/** The live feed (and its recordings): the local one when the app runs locally. */
const liveFeedUrl = () => (import.meta as any).env?.VITE_LIVE_FEED ?? (/^(localhost|127\.0\.0\.1)$/.test(location.hostname) ? "http://127.0.0.1:8788" : "https://live.usestead.xyz");

/** The recorded rescue the live board replays: a real auction on Sepolia, rebuilt from the chains. */
const REPLAY_URL = "/replays/sepolia-demo-rescue-8.json";
/** Recorded rescues the live board can replay (?replay=<id>). */
const REPLAYS: Recording[] = [
  { id: "mainnet-90", label: "Rescue 90 · pooled, bought back", url: "/replays/mainnet-rescue-90.json", net: "mainnet", chain: "arbitrum" },
  { id: "mainnet-89", label: "Rescue 89 · pooled, bought back", url: "/replays/mainnet-rescue-89.json", net: "mainnet", chain: "base" },
  { id: "mainnet-84", label: "Rescue 84 · pooled, bought back", url: "/replays/mainnet-rescue-84.json", net: "mainnet", chain: "base" },
  { id: "mainnet-82", label: "Rescue 82 · pooled, settled", url: "/replays/mainnet-rescue-82.json", net: "mainnet" },
  { id: "mainnet-81", label: "Rescue 81 · bought back", url: "/replays/mainnet-rescue-81.json", net: "mainnet" },
  { id: "mainnet-78", label: "Rescue 78 · settled", url: "/replays/mainnet-rescue-78.json", net: "mainnet" },
  { id: "8", label: "Rescue 8", url: "/replays/sepolia-demo-rescue-8.json", net: "testnet" },
  { id: "10", label: "Rescue 10 · pooled", url: "/replays/sepolia-demo-rescue-10.json", net: "testnet" },
  { id: "11", label: "Rescue 11 · pooled", url: "/replays/sepolia-demo-rescue-11.json", net: "testnet" },
  { id: "14", label: "Rescue 14 · pooled", url: "https://live.usestead.xyz/rescue/sepolia-demo.steadfi.testnet/14.json", net: "testnet" },
];
/** The Sepolia demo contract's recordings (its rescue pages, lists and proofs). */
const TESTNET_REPLAYS = REPLAYS.filter((x) => x.net === "testnet");
/** Before any size is known: the largest real-funds rescue when this was written. */
const DEFAULT_REPLAY = "mainnet-89";
/** The replay picker's list: the shipped and mainnet recordings above, plus every testnet rescue the
 *  feed has recorded (Sepolia, Base Sepolia, Arbitrum Sepolia). The Proofs page keeps REPLAYS. */
const PICKS: Recording[] = [];
let replayNote = ""; // shown once on the replay that opened because nothing was live
const MAINNET_CONTRACT = "app.usestead.near";
/** Any recorded rescue by id, read from the live feed (recorded there a few minutes after it ends):
 *  "mainnet-<id>" on app.usestead.near, "sepolia-demo:<id>" / "steadfi:<id>" / "multi:<id>" on testnet. */
function feedReplay(r: string | null): Recording | null {
  let m = r ? /^mainnet-(\d+)$/.exec(r) : null;
  if (m) return { id: r!, label: `Rescue ${m[1]}`, url: `${liveFeedUrl()}/rescue/${MAINNET_CONTRACT}/${m[1]}.json`, net: "mainnet" };
  m = r ? /^(sepolia-demo|steadfi|multi):(\d+)$/.exec(r) : null;
  if (m) {
    const contract = m[1] === "steadfi" ? "steadfi.testnet" : `${m[1]}.steadfi.testnet`;
    return { id: r!, label: `Rescue ${m[2]}${m[1] === "sepolia-demo" ? "" : ` · ${contract}`}`, url: `${liveFeedUrl()}/rescue/${contract}/${m[2]}.json`, net: "testnet", ...(m[1] === "multi" ? {} : { chain: "sepolia" }) };
  }
  return null;
}
const picks = () => (PICKS.length ? PICKS : REPLAYS);
/** ?replay=<id>, else the largest completed real-funds rescue (top-up in $ at its opening price). */
const replayId = () => {
  const r = new URLSearchParams(location.search).get("replay");
  if (picks().some((x) => x.id === r)) return r!;
  const d = feedReplay(r);
  if (d) {
    REPLAYS.push(d);
    if (PICKS.length) PICKS.push(d);
  }
  return d ? d.id : biggestRescue(picks(), DEFAULT_REPLAY);
};
const FEED_SHORT: Record<string, string> = { "sepolia-demo.steadfi.testnet": "sepolia-demo", "steadfi.testnet": "steadfi", "multi.steadfi.testnet": "multi" };
// every mainnet rescue the feed has recorded joins the replay picker (newest first); the feed's copy
// replaces a shipped file (it carries the settlement's steps too)
// the shipped files' one-line summaries (sizes, winners) for the picker
const shippedIndex: Promise<Record<string, Partial<Recording>>> = fetch("/replays/index.json", { signal: AbortSignal.timeout(8000) })
  .then((r) => (r.ok ? r.json() : { replays: {} }))
  .then((j) => j.replays ?? {}, () => ({}));
const replaysReady = Promise.all([feedRecordings(), shippedIndex]).then(([list, shipped]) => {
  for (const r of REPLAYS) Object.assign(r, shipped[r.url.split("/").pop()!] ?? {});
  const summary = (x: (typeof list)[number]) => {
    const { contract: _c, rescueId: _r, winners: _w, events: _e, ...rest } = x as typeof x & Record<string, unknown>;
    return rest as Partial<Recording>;
  };
  for (const x of list.filter((y) => y.contract === MAINNET_CONTRACT)) {
    const id = `mainnet-${x.rescueId}`;
    const entry: Recording = { id, label: `Rescue ${x.rescueId} · ${x.winners > 1 ? "pooled, " : ""}${x.outcome}`, url: `${liveFeedUrl()}/rescue/${MAINNET_CONTRACT}/${x.rescueId}.json`, net: "mainnet", ...summary(x), ...(x.chain ? { chain: x.chain } : {}) };
    const i = REPLAYS.findIndex((y) => y.id === id);
    // the feed's copy carries the settlement's steps; a shipped summary fills what an older feed lacks
    if (i >= 0) REPLAYS[i] = { ...REPLAYS[i], ...entry };
    else REPLAYS.push(entry);
  }
  const n = (x: Recording) => Number(x.id.replace("mainnet-", ""));
  const main = REPLAYS.filter((x) => x.net === "mainnet").sort((a, b) => n(b) - n(a));
  const rest = REPLAYS.filter((x) => x.net !== "mainnet");
  REPLAYS.splice(0, REPLAYS.length, ...main, ...rest);
  // the picker: those, plus the feed's testnet rescues (a shipped Sepolia demo file keeps its id)
  const all: Recording[] = [...REPLAYS];
  for (const x of list) {
    const short = FEED_SHORT[x.contract];
    if (!short) continue;
    const url = `${liveFeedUrl()}/rescue/${x.contract}/${x.rescueId}.json`;
    const shippedId = short === "sepolia-demo" ? String(x.rescueId) : null;
    const j = shippedId ? all.findIndex((y) => y.id === shippedId) : -1;
    const entry: Recording = { id: shippedId ?? `${short}:${x.rescueId}`, label: `Rescue ${x.rescueId}`, url, net: "testnet", ...summary(x), chain: x.chain || "sepolia" };
    if (j >= 0) all[j] = { ...all[j], ...entry, label: all[j].label };
    else all.push(entry);
  }
  PICKS.splice(0, PICKS.length, ...all);
});
/** #/live opens on LIVE; ?replay=<id> (or the REPLAY switch) opens a recorded rescue; ?demo opens DEMO. */
const boardMode = (): BoardMode => {
  const q = new URLSearchParams(location.search);
  return q.has("replay") ? "replay" : q.has("demo") ? "demo" : "live";
};
function setBoardMode(m: BoardMode) {
  const u = new URL(location.href);
  if (m === "replay") u.searchParams.set("replay", replayId());
  else u.searchParams.delete("replay");
  // DEMO keeps the chain it was on (?demo=base-sepolia); Sepolia when none was picked
  if (m === "demo") u.searchParams.set("demo", u.searchParams.get("demo") ?? "");
  else u.searchParams.delete("demo");
  // choosing LIVE sticks even when nothing is live (otherwise the page opens on a replay)
  if (m === "live") u.searchParams.set("live", "");
  else u.searchParams.delete("live");
  u.searchParams.delete("t");
  history.replaceState(null, "", u);
  fill("live");
}

type Route = "overview" | "how" | "live" | "try" | "borrow" | "mainnet" | "rescues" | "positions" | "stewards" | "run" | "claims" | "proofs";

const NAV: { id: Route; label: string; icon: IconName }[] = [
  { id: "overview", label: "Overview", icon: "overview" },
  { id: "how", label: "How it works", icon: "proofs" },
  { id: "live", label: "Live auctions", icon: "live" },
  { id: "try", label: "Protect a position", icon: "rescues" },
  { id: "borrow", label: "Borrow from NEAR", icon: "near" },
  { id: "mainnet", label: "On mainnet", icon: "ethereum" },
  { id: "rescues", label: "Rescues", icon: "rescues" },
  { id: "positions", label: "Positions", icon: "positions" },
  { id: "stewards", label: "Stewards", icon: "stewards" },
  { id: "run", label: "Run a steward", icon: "stewards" },
  { id: "claims", label: "Claims", icon: "claims" },
  { id: "proofs", label: "Proofs", icon: "proofs" },
];

/** What each page will hold; shown until the page is built (no invented figures). */
const PAGES: Record<Route, { label: string; title: string; body: string }> = {
  overview: { label: "OVERVIEW", title: "Overview", body: "Totals across every rescue, read from the contract. Built after the live board." },
  live: { label: "LIVE AUCTIONS", title: "Live auctions", body: "The live board replays a recorded rescue from its event log: annunciator, health gauge, flip clock, bid ladder, stewards and journal. It is the next step." },
  mainnet: { label: "MAINNET", title: "On mainnet", body: "" },
  try: { label: "PROTECT AN AAVE POSITION", title: "Protect an Aave position", body: "" },
  borrow: { label: "BORROW FROM NEAR", title: "Borrow from NEAR", body: "" },
  how: { label: "HOW IT WORKS", title: "How it works", body: "" },
  rescues: { label: "RESCUES", title: "Rescues", body: "Each rescue with its timeline, cost chart, auction results, claims and proofs." },
  positions: { label: "POSITIONS", title: "Positions", body: "Protected positions and their health factors, each with its evidence mark." },
  stewards: { label: "STEWARDS", title: "Stewards", body: "The five example strategies, their bids and their claims. Anyone can register a steward." },
  run: { label: "RUN A STEWARD", title: "Run a steward", body: "" },
  claims: { label: "CLAIMS", title: "Claims", body: "Open claims with their buy-back windows, and the claims bought back or settled." },
  proofs: { label: "PROOFS", title: "Proofs", body: "Every verified reading and every transaction behind a rescue, linked to its record." },
};

// ───────────────────────────── theme ─────────────────────────────

type Theme = "light" | "dark";
const currentTheme = (): Theme => (document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light");
function setTheme(t: Theme) {
  document.documentElement.setAttribute("data-theme", t);
  try {
    localStorage.setItem("stead-theme", t);
  } catch {
    /* private mode: the choice lasts for this page only */
  }
  for (const b of document.querySelectorAll<HTMLButtonElement>("[data-theme-set]")) b.setAttribute("aria-pressed", String(b.dataset.themeSet === t));
}

// ───────────────────────────── markup ─────────────────────────────

/** The homepage is the empty route; every app route has a name. */
/** The landing page: the site root on usestead.xyz. On app.usestead.xyz the root opens the app. */
const isHome = () => !location.hostname.startsWith("app.") && !NAV.some((n) => n.id === location.hash.replace(/^#\/?/, ""));
const route = (): Route => {
  const r = location.hash.replace(/^#\/?/, "") as Route;
  return NAV.some((n) => n.id === r) ? r : "live";
};

function navItems(active: Route): string {
  return NAV.map(
    (n) => `<a class="st-nav-item st-cut" href="#/${n.id}" data-route="${n.id}"${n.id === active ? ' aria-current="page"' : ""}>
      ${icon(n.icon)}
      <span class="st-nav-label">${n.label}</span>
      <span class="st-nav-count" data-count="${n.id}"></span>
    </a>`,
  ).join("");
}

/** The status card's network: the mainnet position page (?net=mainnet#/try) runs on Ethereum; every other page shows Sepolia. */
// mainnet now spans Ethereum, Base and Arbitrum, so the sidebar names the network, not one chain
const isMainnetRoute = (r: Route) => r === "mainnet" || new URLSearchParams(location.search).get("net") === "mainnet";
const networkName = (r: Route) => (isMainnetRoute(r) ? "Mainnet" : "Testnet");

function sidebarBody(active: Route, inDrawer: boolean): string {
  const t = currentTheme();
  return `
    <div class="st-brand-row">
      <a class="st-brand" href="#/" aria-label="Stead, home">${logo(26)}</a>
      ${inDrawer ? `<button type="button" class="st-icon-btn st-icon-btn--drawer" data-close aria-label="Close menu">${icon("close", 18)}</button>` : ""}
    </div>
    <div class="st-micro">MENU</div>
    <div class="st-nav">${navItems(active)}</div>
    <div class="st-sidebar-foot">
      <dl class="st-status">
        <div><dt>NETWORK</dt><dd data-status="network">${networkName(active)}</dd></div>
        <div><dt>READINGS</dt><dd data-status="readings">—</dd></div>
        <div><dt>STEWARDS</dt><dd data-status="stewards">—</dd></div>
        <div><dt>STATUS</dt><dd data-status="health" title="">—</dd></div>
      </dl>
      <div class="st-seg" role="group" aria-label="Theme">
        <button type="button" data-theme-set="light" aria-pressed="${t === "light"}">LIGHT</button>
        <button type="button" data-theme-set="dark" aria-pressed="${t === "dark"}">DARK</button>
      </div>
      <button type="button" class="st-push st-push--small st-cut st-connect" data-connect aria-live="polite"><span class="st-lamp" aria-hidden="true"></span><span data-connect-label>CONNECT NEAR</span></button>
    </div>`;
}

function page(r: Route): string {
  const p = PAGES[r];
  return `
    <section class="st-panel st-page" aria-labelledby="page-title">
      <header class="st-panel-head">
        <div class="st-label">${p.label}</div>
        <h1 class="st-page-title" id="page-title">${p.title}</h1>
      </header>
      <p class="st-empty">${p.body}</p>
    </section>`;
}

function shell(r: Route): string {
  return `
    <a class="st-skip" href="#content">Skip to content</a>
    <header class="st-appbar">
      <button type="button" class="st-icon-btn st-icon-btn--drawer" data-open aria-label="Open menu" aria-expanded="false" aria-controls="drawer">${icon("menu", 20)}</button>
      <a class="st-appbar-mark" href="#/" aria-label="Stead, home">${logo(22)}</a>
      <span class="st-appbar-right" data-live-chip></span>
    </header>
    <div class="st-shell">
      <nav class="st-sidebar st-panel" aria-label="Main">${sidebarBody(r, false)}</nav>
      <main class="st-content" id="content" tabindex="-1"></main>
    </div>
    <button type="button" class="st-scrim" data-close tabindex="-1" aria-label="Close menu"></button>
    <nav class="st-drawer" id="drawer" aria-label="Main" inert>
      <div class="st-drawer-inner st-panel">${sidebarBody(r, true)}</div>
    </nav>`;
}

// ───────────────────────────── behaviour ─────────────────────────────

const app = document.getElementById("app")!;

function setDrawer(open: boolean) {
  const drawer = document.getElementById("drawer");
  const opener = document.querySelector<HTMLButtonElement>("[data-open]");
  if (!drawer || !opener) return; // the homepage has no drawer
  document.body.classList.toggle("st-drawer-open", open);
  opener.setAttribute("aria-expanded", String(open));
  if (open) {
    drawer.removeAttribute("inert");
    drawer.querySelector<HTMLAnchorElement>(".st-nav-item")?.focus();
  } else {
    drawer.setAttribute("inert", "");
    if (drawer.contains(document.activeElement)) opener.focus();
  }
}

let unmount: () => void = () => {};
function fill(r: Route) {
  unmount();
  unmount = () => {};
  const content = document.querySelector<HTMLElement>("#content")!;
  const q = new URLSearchParams(location.search);
  if (r === "live" && boardMode() === "live" && !q.has("live")) {
    // nothing live right now: open on a recorded rescue instead of an empty board (LIVE is one click)
    let gone = false;
    unmount = () => void (gone = true);
    content.innerHTML = loadingHtml({ label: "LIVE AUCTIONS", step: "Looking for a live rescue", shape: "board" });
    void fetch(`${liveFeedUrl()}/live.json`, { signal: AbortSignal.timeout(4000), cache: "no-store" })
      .then((x) => x.json())
      .then((j) => (j.rescues ?? []).length > 0, () => false)
      .then((isLive) => {
        if (gone) return;
        if (isLive) {
          unmount = mountLive(content, setBoardMode, "live");
          return;
        }
        replayNote = "No rescue is running right now, so this is a recorded one, replayed from its events. LIVE shows the next real rescue; DEMO starts one.";
        fill2();
      });
    const fill2 = () => {
      const u = new URL(location.href);
      u.searchParams.set("replay", replayId());
      history.replaceState(null, "", u);
      fill("live");
    };
    return;
  }
  if (r === "live" && boardMode() !== "replay") {
    unmount = mountLive(content, setBoardMode, boardMode() === "demo" ? "demo" : "live");
  } else if (r === "live") {
    let stop = () => {};
    let gone = false;
    unmount = () => { gone = true; stop(); };
    const note = replayNote;
    replayNote = "";
    // the feed's list first (its recordings carry the settlement's steps), the shipped files if it's slow
    void replaysReady.then(() => {
      if (gone) return;
      const cur = replayId();
      void mountReplay(content, picks().find((x) => x.id === cur)!.url, {
        replays: PICKS.length ? PICKS : REPLAYS,
        current: cur,
        note,
        onMode: setBoardMode,
        onPick(id) {
          const u = new URL(location.href);
          u.searchParams.set("replay", id);
          u.searchParams.delete("t");
          history.replaceState(null, "", u);
          fill("live");
        },
      }).then((s) => (gone ? s() : (stop = s)));
    });
  } else if (r === "rescues" && new URLSearchParams(location.search).has("rescue")) {
    // a recorded rescue's own page (?rescue=<id>)
    // ?rescue=<contract>:<id> ("sepolia-demo:14", "steadfi:20") or a bare id on the demo contract
    const raw = new URLSearchParams(location.search).get("rescue") ?? "";
    const [short, id] = raw.includes(":") ? raw.split(":") : ["sepolia-demo", raw];
    const contract = short === "steadfi" ? "steadfi.testnet" : `${short}.steadfi.testnet`;
    const published = short === "sepolia-demo" ? TESTNET_REPLAYS.find((x) => x.id === id)?.url : undefined;
    void mountRescue(content, [`${liveFeedUrl()}/rescue/${contract}/${id}.json`, ...(published ? [published] : [])]);
  } else if (r === "overview" || r === "positions" || r === "rescues" || r === "claims" || r === "stewards") {
    unmount = mountList(content, r, TESTNET_REPLAYS.map((x) => ({ id: x.id, contract: "sepolia-demo.steadfi.testnet", rescueId: Number(x.id) })));
  } else if (r === "how") {
    unmount = mountHow(content);
  } else if (r === "try") {
    // the wallet libraries load only here (a few hundred KB): say so while they download
    content.innerHTML = loadingHtml({ label: "PROTECT AN AAVE POSITION", step: "Loading the wallet tools", shape: "position" });
    let stop = () => {};
    let gone = false;
    unmount = () => {
      gone = true;
      stop();
    };
    // testnet: a chain picker on top (?chain=); Sepolia (LINK/DAI, the original page) unless another is picked
    const q = new URLSearchParams(location.search);
    const chain = q.get("net") === "mainnet" ? null : q.get("chain") === "base-sepolia" || q.get("chain") === "arbitrum-sepolia" ? q.get("chain") : "sepolia";
    let body = content;
    if (chain) {
      const opts: [string, string][] = [["sepolia", "LINK/DAI"], ["base-sepolia", "WETH/USDC"], ["arbitrum-sepolia", "WETH/USDC"]];
      content.innerHTML = `<div class="st-trypick" role="group" aria-label="Testnet to protect a position on"><span class="st-label">TESTNET</span>${opts
        .map(([k, pair]) => `<a class="st-demo-chainbtn" href="?${k === "sepolia" ? "" : `chain=${k}`}#/try" aria-pressed="${k === chain}">${chainChip(k)}<span class="st-demo-chainpair">${pair}</span></a>`)
        .join("")}</div><div data-trybody></div>`;
      body = content.querySelector<HTMLElement>("[data-trybody]")!;
      body.innerHTML = loadingHtml({ label: "PROTECT AN AAVE POSITION", step: "Loading the wallet tools", shape: "position" });
    }
    if (chain && chain !== "sepolia") {
      void import("./own/trychain").then((m) => (gone ? undefined : (stop = m.mountTryChain(body, chain as "base-sepolia" | "arbitrum-sepolia"))));
    } else
      void import("./own/polyfill")
        .then(() => import("./own/page"))
        .then((m) => (gone ? undefined : (stop = m.mountOwn(body))));
  } else if (r === "borrow") {
    content.innerHTML = loadingHtml({ label: "BORROW FROM NEAR", title: "Aave on Ethereum, Base and now Arbitrum, run from your NEAR wallet", lede: "One NEAR account opens and runs an Aave position on every chain Stead supports. No EVM wallet, no EVM key: NEAR's MPC network signs for the position by the contract's rules, and for your home address when you approve it.", step: "Loading the wallet tools", shape: "borrow" });
    let stop = () => {};
    let gone = false;
    unmount = () => {
      gone = true;
      stop();
    };
    void import("./own/polyfill")
      .then(() => import("./borrow/page"))
      .then((m) => (gone ? undefined : (loadingStep(content, "Reading the contract"), (stop = m.mountBorrow(content)))));
  } else if (r === "run") {
    content.innerHTML = loadingHtml({ label: "RUN A STEWARD", step: "Loading the wallet tools", shape: "form" });
    let stop = () => {};
    let gone = false;
    unmount = () => {
      gone = true;
      stop();
    };
    void import("./own/polyfill")
      .then(() => import("./run/page"))
      .then((m) => (gone ? undefined : (stop = m.mountRun(content))));
  } else if (r === "mainnet") {
    unmount = mountMainnet(content);
  } else if (r === "proofs") {
    // Proofs: the testnet recordings by default, every recorded mainnet rescue on the switch
    const drawProofs = () => {
      const net = listNet(location.search, readStoredNet());
      const bar = `<div class="st-net-bar">${netSwitch(net)}${net === "mainnet" ? `<p class="st-net-note">${MAINNET_NOTE}</p>` : ""}</div>`;
      // after the feed's recordings have joined the list (the shipped ones alone if the feed is down)
      void replaysReady.catch(() => undefined).then(() => mountProofs(content, REPLAYS.filter((x) => x.net === net), { net, bar })).then(() => {
        content.querySelectorAll<HTMLButtonElement>("[data-net]").forEach((b) =>
          b.addEventListener("click", () => {
            if (b.dataset.net === net) return;
            chooseNet(b.dataset.net as "testnet" | "mainnet");
            drawProofs();
          }),
        );
      });
    };
    drawProofs();
  } else content.innerHTML = page(r);
}

let layout: "home" | "app" | null = null;
function render() {
  unmount();
  unmount = () => {};
  if (isHome()) {
    layout = "home";
    document.title = "Stead · liquidation rescue market";
    unmount = mountHome(app, REPLAY_URL);
    window.scrollTo(0, 0);
    return;
  }
  layout = "app";
  const r = route();
  app.innerHTML = shell(r);
  showNear(nearShown);
  fill(r);
  fillStatus();
  document.title = `${PAGES[r].title} · Stead`;
  warmOnIntent(app);
}

/** The wallet pages' code (a few hundred KB) starts downloading the moment a pointer or the keyboard
 *  reaches their menu link, so most of it is in by the click. Each is fetched at most once. */
const WARM: Partial<Record<Route, () => Promise<unknown>>> = {
  try: () => import("./own/polyfill").then(() => import("./own/page")),
  borrow: () => import("./own/polyfill").then(() => import("./borrow/page")),
  run: () => import("./own/polyfill").then(() => import("./run/page")),
  live: () => import("./board/live"),
};
const warmed = new Set<string>();
let warmBound = false;
function warmOnIntent(root: HTMLElement) {
  if (warmBound) return;
  warmBound = true;
  const go = (e: Event) => {
    const r = (e.target as HTMLElement).closest<HTMLElement>("[data-route]")?.dataset.route as Route | undefined;
    if (!r || warmed.has(r) || !WARM[r]) return;
    warmed.add(r);
    void WARM[r]!().catch(() => warmed.delete(r));
  };
  for (const ev of ["pointerover", "focusin", "touchstart"]) root.addEventListener(ev, go, { passive: true });
}

/** The sidebar's status card, from the contracts' records: how Sepolia readings are proven and how many stewards are registered. */
/** The health watcher's one line (reserves, reporters, demo runners, OutLayer), every 2 minutes; the
 *  open items in the tooltip. Text only: amber and red keep their meanings (exposure, liquidation). */
async function fillHealth() {
  const put = (text: string, title: string) =>
    document.querySelectorAll<HTMLElement>('[data-status="health"]').forEach((el) => {
      el.textContent = text;
      el.title = title;
    });
  try {
    const r = await fetch(`${liveFeedUrl()}/health.json`, { signal: AbortSignal.timeout(6000), cache: "no-store" });
    const j = r.ok ? await r.json() : null;
    if (!j?.summary) return put("—", "");
    put(j.summary.level === "ok" ? "All normal" : j.summary.text, (j.alerts ?? []).map((a: { text: string }) => a.text).join("\n"));
  } catch {
    put("—", "");
  }
}
setTimeout(() => void fillHealth(), 1500);
setInterval(() => void fillHealth(), 120_000);

function fillStatus(force?: "mainnet" | "testnet") {
  const isMain = force ? force === "mainnet" : isMainnetRoute(route());
  if (isMain) {
    // mainnet: the stewards registered on app.usestead.near and how its positions' readings are proven
    const put = (k: string, v: string) => document.querySelectorAll<HTMLElement>(`[data-status="${k}"]`).forEach((el) => (el.textContent = v));
    const sig = new AbortController().signal;
    const showRead = (positions: { health?: { source?: string } | null }[]) => {
      const read = positions.filter((p) => p.health);
      put("readings", read.length ? `${read.filter((p) => p.health!.source === "verified").length}/${read.length} proven` : "—");
    };
    void import("./own/snapshot").then(async ({ contractSnapshot }) => {
      // the live feed's copy of the contract first; the chain only when the feed can't answer
      const snap = await contractSnapshot(MAINNET_CONTRACT);
      if (snap) {
        put("stewards", `${snap.raw.stewards.length} registered`);
        return showRead(snap.raw.positions as { health?: { source?: string } | null }[]);
      }
      const { view } = await import("./mainnet/chainlist");
      const roles = await view<[string, string[], string[], boolean]>("get_roles", {}, sig).catch(() => null);
      if (roles) put("stewards", `${roles[2].length} registered`);
      let proven = 0, read = 0;
      for (let i = 0; i < 50; i++) {
        const p = await view<{ health?: { source?: string } } | null>("get_position", { position_id: i }, sig).catch(() => null);
        if (!p) break;
        if (p.health) {
          read++;
          if (p.health.source === "verified") proven++;
        }
      }
      put("readings", read ? `${proven}/${read} proven` : "—");
    });
    return;
  }
  loadRecords().then(
    ({ rec }) => {
      const sep = rec.positions.filter((p) => p.chain === "Sepolia" && p.hfSource);
      const proven = sep.filter((p) => p.hfSource === "verified").length;
      for (const el of document.querySelectorAll<HTMLElement>('[data-status="readings"]')) el.textContent = sep.length ? `${proven}/${sep.length} proven` : "—";
      for (const el of document.querySelectorAll<HTMLElement>('[data-status="stewards"]')) el.textContent = `${rec.stewards.length} registered`;
    },
    () => {},
  );
}

addEventListener("stead:net", (e) => fillStatus((e as CustomEvent<"mainnet" | "testnet">).detail));

function onRoute() {
  if ((isHome() ? "home" : "app") !== layout) return render();
  if (layout === "home") return;
  const r = route();
  for (const a of document.querySelectorAll<HTMLAnchorElement>(".st-nav-item")) {
    if (a.dataset.route === r) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
  for (const el of document.querySelectorAll<HTMLElement>('[data-status="network"]')) el.textContent = networkName(r);
  fill(r);
  document.title = `${PAGES[r].title} · Stead`;
  if (document.body.classList.contains("st-drawer-open")) setDrawer(false);
}

// The NEAR wallet button (sidebar and drawer): connect through NEAR Connector, show the account,
// a second click disconnects. The connector loads only when used or when a visitor was connected.
let nearShown: string | null = null;
function showNear(a: string | null) {
  nearShown = a;
  for (const el of document.querySelectorAll<HTMLElement>("[data-connect-label]")) el.textContent = a ? (a.length > 22 ? `${a.slice(0, 20)}…` : a) : "CONNECT NEAR";
  for (const b of document.querySelectorAll<HTMLElement>("[data-connect]")) {
    b.classList.toggle("is-connected", !!a);
    b.title = a ? `Connected as ${a}. Click to disconnect.` : "Connect a NEAR testnet wallet";
  }
}
async function nearButton() {
  const w = await import("./wallet/near");
  if (nearShown) {
    if (confirmDisconnect()) await w.disconnectNear();
    return;
  }
  for (const el of document.querySelectorAll<HTMLElement>("[data-connect-label]")) el.textContent = "CONNECTING…";
  try {
    await w.connectNear();
  } catch {
    /* closed the wallet window */
  }
  showNear(await w.nearAccount());
}
/** Disconnect needs no dialog: the button label already says who is connected; a second click within 4 s confirms. */
let armedAt = 0;
function confirmDisconnect(): boolean {
  if (Date.now() - armedAt < 4000) return true;
  armedAt = Date.now();
  for (const el of document.querySelectorAll<HTMLElement>("[data-connect-label]")) el.textContent = "CLICK AGAIN TO DISCONNECT";
  setTimeout(() => showNear(nearShown), 4000);
  return false;
}
void import("./wallet/near").then(async (w) => {
  w.onNearAccount(showNear);
  showNear(await w.nearAccount());
});

app.addEventListener("click", (e) => {
  const t = e.target as HTMLElement;
  if (t.closest("[data-connect]")) return void nearButton();
  // menu links open a page fresh: page options (?rescue, ?replay, ?demo) belong to the page they were set on
  const nav = t.closest<HTMLAnchorElement>("a.st-nav-item");
  if (nav && location.search && !(e as MouseEvent).metaKey && !(e as MouseEvent).ctrlKey) {
    e.preventDefault();
    history.pushState(null, "", location.pathname + nav.getAttribute("href"));
    onRoute();
    return;
  }
  const theme = t.closest<HTMLButtonElement>("[data-theme-set]");
  if (theme) return setTheme(theme.dataset.themeSet as Theme);
  if (t.closest("[data-open]")) return setDrawer(true);
  if (t.closest("[data-close]")) return setDrawer(false);
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && document.body.classList.contains("st-drawer-open")) setDrawer(false);
});
// Leaving the mobile layout with the drawer open closes it.
matchMedia("(min-width: 900px)").addEventListener("change", (m) => m.matches && setDrawer(false));
// Follow the system theme until the viewer picks one.
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", (m) => {
  let saved: string | null = null;
  try {
    saved = localStorage.getItem("stead-theme");
  } catch {}
  if (!saved) {
    document.documentElement.setAttribute("data-theme", m.matches ? "dark" : "light");
    for (const b of document.querySelectorAll<HTMLButtonElement>("[data-theme-set]")) b.setAttribute("aria-pressed", String(b.dataset.themeSet === currentTheme()));
  }
});
window.addEventListener("hashchange", onRoute);

bindCrowns();
render();
startAgoTicker();
// Screenshot/testing aid: ?drawer=open opens the drawer on load.
if (new URLSearchParams(location.search).get("drawer") === "open") setDrawer(true);
