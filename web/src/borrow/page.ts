// "Borrow from NEAR": an Aave position on Base (or Ethereum) run from a NEAR wallet alone. Every EVM
// transaction is either built and signed by the Stead contract's rules through MPC (the position) or
// signed by MPC as the user's own NEAR account (their home address). No EVM wallet, no EVM key.
import { chainCluster } from "../chainchip";
import { formatEther, formatUnits, parseEther, parseUnits, type Address, type Hex } from "viem";
import { chainById, chainByKey, knownSymbol, TOKENS, type ChainKey } from "../../../stewards/src/chains";
import { tokenMark } from "../own/tokenmarks";
import { icon, type IconName } from "../icons";
import { connectNear, nearAccount, onNearAccount, setNearNetwork, nearNetwork, nearCall } from "../wallet/near";
import { chainHistory, rescueHistory, browserHistory, logStep, rescueWatchHref, type HistRow } from "./history";
import { hfAfterBorrow, maxBorrow, hfAfterWithdraw, maxWithdraw, debtWithMargin, repayPlan, hfAfterRepay } from "./logic";
import { aTokenOf, debtTokenOf } from "./net";
import { BORROW_NET, borrowForHf, buybackSend, gasReserveWei, homeTx, payloadOf, signedHomeTx, MIN_BORROW_HF, evmTxLink, minBorrowHf, type Net } from "./logic";
import { accountData, broadcast, callResult, evm, homeFees, homeOf, mpcSign, nativeBalance, steadView, tokenBalance } from "./net";
import { openFund } from "./fund";
import { readMarkets, readPositions, recall, remember } from "./reads";
import { openHomeWallet } from "./homewallet";
import { positionGasLimit } from "../../../stewards/src/gaslimits";
import { homeTransferGas } from "../../../stewards/src/gaslimits";
const homeGas = (kind: "native" | "erc20", chain: string) => homeTransferGas(kind, chainByKey(chain)?.id);

/** The chains each network's contract has markets on, in the order shown. */


export type Market = { id: number; chain_id: number; pool: Address; collateral: Address; debt: Address; collateral_decimals: number; debt_decimals: number; lt_bps: number; gas_limit_cap: string; max_fee_cap: string };
export type MarketExt = { gateway: Address | null; a_collateral: Address | null; l1_fee_cap: string };
export type Position = { id: number; owner: string; market_id: number; evm_address: Address; payout: string; next_nonce: number; open_rescues: number[]; active_auction: number | null; pending: { signed_raw: string | null } | null };
type Claim = { owed_units: string; status: string; owner: string; expires_at: string };

export const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
export const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const fmt = (v: bigint, d: number, p = 6) => {
  const s = formatUnits(v, d);
  const [w, f = ""] = s.split(".");
  return f ? `${w}.${f.slice(0, p).replace(/0+$/, "") || "0"}` : w;
};
export const chainKeyOf = (id: number): ChainKey => (chainById(id)?.key ?? "ethereum") as ChainKey;

/** A call to this screen's own Stead contract (multi.steadfi.testnet / app.usestead.near), never the
 *  site's older testnet contract that the Protect page uses. */
const stead = (net: Net, method: string, args: object, gasTgas = 150n) => nearCall(BORROW_NET[net].contract, method, args, gasTgas);

/** A dialog closes (or minimises) on a click outside its box, and moves when dragged by its header. */
export function dialogBehaviour(d: HTMLDialogElement, onOutside: () => void) {
  d.addEventListener("click", (e) => {
    const r = d.getBoundingClientRect();
    const out = e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    if (out && e.target === d) onOutside();
  });
  let dx = 0, dy = 0, sx = 0, sy = 0, dragging = false;
  d.addEventListener("pointerdown", (e) => {
    const head = (e.target as HTMLElement).closest(".st-bw-fundhead, .st-bw-draghead");
    if (!head || (e.target as HTMLElement).closest("button, a, input, select")) return;
    dragging = true;
    sx = e.clientX - dx;
    sy = e.clientY - dy;
    (head as HTMLElement).setPointerCapture(e.pointerId);
  });
  d.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    const r = d.getBoundingClientRect();
    // keep at least 60px of the dialog on screen
    dx = Math.max(-r.left + dx - r.width + 60, Math.min(innerWidth - r.left + dx - 60, e.clientX - sx));
    dy = Math.max(-r.top + dy, Math.min(innerHeight - r.top + dy - 60, e.clientY - sy));
    d.style.translate = `${dx}px ${dy}px`;
  });
  d.addEventListener("pointerup", () => (dragging = false));
  d.addEventListener("pointercancel", () => (dragging = false));
}

// ───────────── the step runner (one dialog per action; each step shows what it sends and its links) ─────────────

export type Step = { title: string; detail: string; run: (log: (html: string) => void) => Promise<void> };
export function runSteps(title: string, steps: Step[], onDone: () => void) {
  const d = document.createElement("dialog");
  d.className = "st-bw-dialog";
  d.innerHTML = `<div class="st-label st-bw-draghead">${esc(title.toUpperCase())}</div>
    <ol class="st-bw-steps">${steps.map((s, i) => `<li data-i="${i}"><span class="st-bw-stepdot"></span><div><strong>${esc(s.title)}</strong><p>${s.detail}</p><div class="st-bw-steplog"></div></div></li>`).join("")}</ol>
    <p class="st-bw-err" hidden></p>
    <div class="st-bw-row"><button class="st-bw-btn st-cut" data-go>START</button><button class="st-bw-btn st-bw-btn--ghost st-cut" data-close>CLOSE</button></div>`;
  document.body.append(d);
  d.showModal();
  let busy = false;
  // closing never stops what is already on chain: the page re-reads the position when it's confirmed
  d.addEventListener("cancel", (e) => {
    e.preventDefault();
    close();
  });
  const close = () => {
    if (!d.isConnected) return;
    d.close();
    d.remove();
    onDone();
  };
  dialogBehaviour(d, close);
  d.querySelector<HTMLButtonElement>("[data-close]")!.onclick = () => close();
  const go = d.querySelector<HTMLButtonElement>("[data-go]")!;
  let next = 0;
  go.onclick = async () => {
    busy = true;
    go.disabled = true;
    d.querySelector<HTMLButtonElement>("[data-close]")!.textContent = "CLOSE (KEEPS GOING)";
    const err = d.querySelector<HTMLElement>(".st-bw-err")!;
    err.hidden = true;
    for (; next < steps.length; next++) {
      const li = d.querySelector<HTMLElement>(`li[data-i="${next}"]`)!;
      li.dataset.state = "run";
      const logEl = li.querySelector<HTMLElement>(".st-bw-steplog")!;
      try {
        await steps[next].run((h) => (logEl.innerHTML += `<div>${h}</div>`));
        li.dataset.state = "done";
      } catch (e) {
        li.dataset.state = "fail";
        err.textContent = `${steps[next].title} stopped: ${(e as Error).message.slice(0, 220)}. Nothing after it was sent; START retries this step.`;
        err.hidden = false;
        go.textContent = "RETRY";
        go.disabled = false;
        busy = false;
        return;
      }
    }
    busy = false;
    go.hidden = true;
    d.querySelector<HTMLButtonElement>("[data-close]")!.textContent = "DONE";
  };
}

const link = (href: string, label: string) => (href ? `<a class="st-textlink" href="${href}" target="_blank" rel="noopener">${esc(label)}${icon("external", 12)}</a>` : esc(label));

// ───────────── contract-signed position transactions ─────────────

const STEP_LABEL: Record<string, string> = { deposit_eth: "supply ETH", approve: "approve to Aave", supply: "supply WETH", borrow: "borrow USDC", transfer_debt: "send USDC to the home address", repay: "repay", approve_gateway: "approve aWETH to the gateway", withdraw_eth: "withdraw ETH", withdraw: "withdraw", sweep_eth: "move gas ETH home" };
function gasFor(name: string, m: Market) {
  const chain = chainKeyOf(m.chain_id);
  const maxFee = chain === "ethereum" ? 1_000_000_000n : 100_000_000n; // 1 gwei / 0.1 gwei ceilings
  const cap = BigInt(m.gas_limit_cap), fcap = BigInt(m.max_fee_cap);
  // per chain: Arbitrum's limits carry its L1 allowance (gaslimits.ts); never above the market's cap
  const lim = positionGasLimit(name, m.chain_id, cap);
  const fee = maxFee < fcap ? maxFee : fcap;
  return { gas_limit: String(lim), max_fee_per_gas: String(fee), max_priority_fee_per_gas: String(fee / 10n < 1_000_000n ? fee / 10n : 1_000_000n) };
}
/** One position transaction: sign_action from the NEAR wallet, then broadcast the contract-signed bytes
 *  (anyone may; the keeper does too) and wait until the contract records its nonce. */
export function positionStep(net: Net, account: string, p: Position, m: Market, name: string, action: object, title: string, detail: string): Step {
  const chain = chainKeyOf(m.chain_id);
  return {
    title,
    detail,
    run: async (log) => {
      const before = (await steadView<Position>(net, "get_position", { position_id: p.id })).next_nonce;
      const out = await stead(net, "sign_action", { position_id: p.id, action, gas: gasFor(name, m) }, 150n);
      const { hash } = await callResult(net, out, account);
      log(`Signed by MPC: ${link(hash ? BORROW_NET[net].nearExplorer + hash : "", "NEAR transaction")}`);
      logStep(net, p.id, `You signed: ${STEP_LABEL[name] ?? name}`, hash ? BORROW_NET[net].nearExplorer + hash : undefined);
      for (let i = 0; i < 120; i++) {
        const q = await steadView<Position>(net, "get_position", { position_id: p.id });
        if (q.next_nonce > before) return log("Confirmed on the contract.");
        if (q.pending?.signed_raw && i % 5 === 0) {
          const raw = (q.pending.signed_raw.startsWith("0x") ? q.pending.signed_raw : `0x${q.pending.signed_raw}`) as Hex;
          const sent = await evm(chain).sendRawTransaction({ serializedTransaction: raw }).catch(() => null);
          if (sent) log(`Sent: ${link(evmTxLink(chain, sent), "on " + (chainById(m.chain_id)?.explorer?.label ?? "the explorer"))}. Waiting for the keeper to confirm it on the contract.`);
        }
        await new Promise((res) => setTimeout(res, 3000));
      }
      throw new Error("not confirmed in 6 minutes: the keeper confirms each transaction; check it is running");
    },
  };
}
/** One home-address transaction: built here, signed by MPC as the user's NEAR account, checked, broadcast. */
export function homeStep(net: Net, account: string, home: Address, chain: ChainKey, build: (f: Awaited<ReturnType<typeof homeFees>>) => Parameters<typeof homeTx>[0], gas: bigint, title: string, detail: string, logTo?: number): Step {
  return {
    title,
    detail,
    run: async (log) => {
      const f = await homeFees(chain, home);
      const info = chainById(evm(chain).chain!.id)!;
      const tx = homeTx(build(f), { chainId: info.id!, nonce: f.nonce, gas, maxFeePerGas: f.maxFeePerGas, maxPriorityFeePerGas: f.maxPriorityFeePerGas });
      const need = gas * f.maxFeePerGas + (tx.value ?? 0n) + 2_000_000_000_000n; // gas, value, and an L1-fee margin
      const have = await nativeBalance(chain, home);
      if (have < need) throw new Error(`your home address has ${fmt(have, 18)} ETH on ${info.name} and needs about ${fmt(need, 18)} for this (gas included). Send a little ETH to ${home} (Deposit or withdraw > Deposit), then retry`);
      log(`Your wallet will ask you to sign a 32-byte hash for the MPC network: it is this transaction, from your home address ${short(home)}.`);
      const { hash, sig } = await mpcSign(net, account, payloadOf(tx), home);
      log(`Signed by MPC: ${link(hash ? BORROW_NET[net].nearExplorer + hash : "", "NEAR transaction")}`);
      const signed = await signedHomeTx(tx, sig, home);
      const r = await broadcast(chain, signed);
      log(`${r.ok ? "Mined" : "REVERTED"} in block ${r.block}: ${link(evmTxLink(chain, r.hash), "on " + info.explorer!.label)}`);
      if (logTo !== undefined) logStep(net, logTo, `From your home address: ${title}`, hash ? BORROW_NET[net].nearExplorer + hash : undefined);
      if (!r.ok) throw new Error("the transaction reverted");
    },
  };
}

// ───────────── the page ─────────────

/** Aave's own app for a market, where a position can be watched by its address (see the "?" help). */
const AAVE_MARKET: Partial<Record<ChainKey, string>> = { base: "proto_base_v3", ethereum: "proto_mainnet_v3", "base-sepolia": "proto_base_sepolia_v3" };
const aaveUrl = (chain: ChainKey) => `https://app.aave.com/?marketName=${AAVE_MARKET[chain] ?? "proto_base_v3"}`;
/** The health factor's colour band (the position dashboard's scale): under 1.10, under 1.15, under 1.50, safe. */
const hfBand = (hf: number | null) => (hf === null ? "safe" : hf < 1.1 ? "danger" : hf < 1.15 ? "exposure" : hf < 1.5 ? "caution" : "safe");

type Snapshot = { debtUnits: bigint; homeUsdc: bigint; aTok: Address; aBal: bigint; q: Position; eth: bigint; collateralBase: bigint; debtBase: bigint; ltBps: number; hf: number | null; coll: bigint; debtHeld: bigint; claims: { id: string; c: Claim }[] };
type HomeBal = { symbol: string; value: bigint; decimals: number };

export function mountBorrow(root: HTMLElement): () => void {
  let alive = true;
  const qs = new URLSearchParams(location.search);
  let net: Net = qs.get("net") === "mainnet" ? "mainnet" : qs.get("net") === "testnet" ? "testnet" : nearNetwork() === "mainnet" ? "mainnet" : "testnet";
  /** Read-only view of an account's positions (no wallet; every action disabled): ?viewas=<account>. */
  const viewAs = qs.get("viewas");
  let account: string | null = null;
  let home: Address | null = null;
  let homeBals: HomeBal[] | null = null;
  let markets: (Market & { ext: MarketExt | null })[] | null = null;
  let marketId: number | null = null;
  let positions: Position[] | null = null;
  let selected: number | null = null;
  let snap: Snapshot | null = null;
  let helpOpen = false;
  let borrowOpen = false;
  let borrowAmt = "";
  let withdrawOpen = false;
  let repayOpen = false;
  let repayAmt = "";
  let withdrawAmt = "";
  let hist: HistRow[] | null = null;
  let histFor: number | null = null;
  let histAll = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const readOnly = () => !!viewAs && account === viewAs;
  const market = () => markets?.find((x) => x.id === marketId) ?? null;
  const chainOfMarket = () => (market() ? chainKeyOf(market()!.chain_id) : null);

  root.innerHTML = `<section class="st-panel st-page st-bw">
    <div class="st-label">BORROW FROM NEAR</div>
    <h1 class="st-bw-h1">Aave on Ethereum, Base and now Arbitrum, run from your NEAR wallet</h1>
    <p class="st-bw-lede">One NEAR account opens and runs an Aave position on every chain Stead supports. No EVM wallet, no EVM key: NEAR's MPC network signs for the position by the contract's rules, and for your home address when you approve it.</p>
    <div class="st-bw-cluster">${chainCluster({ label: "Chains where live rescues run now" })}</div>
    <div class="st-bw-bar">
      <div class="st-seg" role="group" aria-label="Network"><button data-net="testnet">TESTNET</button><button data-net="mainnet">MAINNET</button></div>
      <span class="st-bw-netnote" data-netnote></span>
    </div>
    <div class="st-bw-grid"><div class="st-bw-col st-bw-left" data-left></div><div class="st-bw-col"><div class="st-bw-col" data-right></div><div data-boardbox></div><div data-histbox></div></div></div>
  </section>`;
  const left = root.querySelector<HTMLElement>("[data-left]")!;
  const right = root.querySelector<HTMLElement>("[data-right]")!;

  function paintNet() {
    for (const b of root.querySelectorAll<HTMLButtonElement>("[data-net]")) b.setAttribute("aria-pressed", String(b.dataset.net === net));
    root.querySelector<HTMLElement>("[data-netnote]")!.textContent = net === "mainnet" ? "Real funds · capped at $150 per position · unaudited" : "Test funds";
  }
  for (const b of root.querySelectorAll<HTMLButtonElement>("[data-net]"))
    b.onclick = () => {
      if (b.dataset.net === net) return;
      net = b.dataset.net as Net;
      setNearNetwork(net);
      account = home = null;
      homeBals = markets = positions = null;
      snap = null;
      selected = marketId = null;
      void loadSafe();
    };

  // ── left: your home, then your positions ──
  function paintLeft() {
    if (!account) {
      left.innerHTML = `<div class="st-bw-card st-bw-home-card"><div class="st-bw-cardhead st-bw-cardhead--home">${icon("near", 14)}<span>YOUR NEAR WALLET</span></div>
        <p>Connect a NEAR wallet on ${net === "mainnet" ? "mainnet" : "testnet"}. It's the only wallet this page uses.</p>
        <button class="st-bw-btn st-cut" data-connect>CONNECT NEAR</button></div>`;
      left.querySelector<HTMLButtonElement>("[data-connect]")!.onclick = async () => {
        account = await connectNear();
        void loadSafe();
      };
      return;
    }
    const c = chainOfMarket() ? chainByKey(chainOfMarket()!) : null;
    const bals = homeBals
      ? `<ul class="st-bw-hbals">${homeBals.map((b) => `<li>${tokenMark(b.symbol, 18)}<span>${fmt(b.value, b.decimals, 4)}</span><small>${esc(b.symbol)}</small></li>`).join("")}</ul>`
      : `<p class="st-reading st-reading--inline"><span class="st-reading-lamp" aria-hidden="true"></span>Reading balances</p>`;
    const mine = (positions ?? []).filter((p) => p.market_id === marketId);
    left.innerHTML = `<div class="st-bw-card st-bw-home-card">
        <div class="st-bw-cardhead st-bw-cardhead--home">${icon("near", 14)}<span>YOUR HOME ADDRESS</span></div>
        <p class="st-bw-acct">${esc(account)}</p>
        <p class="st-mono st-bw-addr" title="${home ?? ""}">${home ? esc(home) : `<span class="st-reading st-reading--inline st-reading--mono"><span class="st-reading-lamp" aria-hidden="true"></span>deriving from NEAR's MPC network</span>`}</p>
        ${home ? `<button class="st-bw-hbalrow" data-homewallet aria-label="Open your home wallet"><span class="st-label">${esc((c?.name ?? "").toUpperCase())} BALANCES</span>${bals}</button>` : ""}
        <button class="st-bw-btn st-cut" data-homewallet ${home ? "" : "disabled"}>${icon("external", 12)} DEPOSIT OR WITHDRAW</button>
      </div>
      <div class="st-bw-card">
        <div class="st-label">CHAIN</div>
        ${markets ? chainPicker(markets) : `<p class="st-reading st-reading--inline"><span class="st-reading-lamp" aria-hidden="true"></span>Reading the markets</p>`}
        <div class="st-label">YOUR AAVE POSITIONS</div>
        ${positions === null ? `<p class="st-reading st-reading--inline"><span class="st-reading-lamp" aria-hidden="true"></span>Reading your positions</p>` : mine.length ? `<ul class="st-bw-plist">${mine.map((p) => `<li class="st-bw-prow"><button data-pos="${p.id}" aria-pressed="${p.id === selected}"><span class="st-bw-aave">AAVE</span> #${p.id} <span class="st-mono">${short(p.evm_address)}</span>${p.active_auction !== null ? `<span class="st-bw-pflag">AUCTION</span>` : p.open_rescues.length ? `<span class="st-bw-pflag">CLAIM OPEN</span>` : ""}</button><button class="st-bw-peekbtn st-cut" data-peek="${p.id}" aria-label="Peek at position #${p.id}">PEEK</button></li>`).join("")}</ul>` : `<p class="st-bw-quiet">None on this chain yet.</p>`}
        <button class="st-bw-btn${mine.length ? " st-bw-btn--ghost" : ""} st-cut" data-open ${readOnly() || !markets ? "disabled" : ""}>${mine.length ? "OPEN ANOTHER POSITION" : "OPEN A POSITION"}</button>
      </div>`;
    for (const b of left.querySelectorAll<HTMLButtonElement>("[data-homewallet]")) b.onclick = () => home && account && openHomeWallet({ net, account, home, onDone: () => void quietRefresh() });
    for (const b of left.querySelectorAll<HTMLButtonElement>("[data-market]"))
      b.onclick = () => {
        marketId = Number(b.dataset.market);
        selected = (positions ?? []).filter((p) => p.market_id === marketId).sort((a, b) => b.id - a.id)[0]?.id ?? null;
        snap = null;
        homeBals = null;
        paintLeft();
        paintRight();
        void readHome();
        void readPosition();
      };
    for (const b of left.querySelectorAll<HTMLButtonElement>("[data-pos]"))
      b.onclick = () => {
        selected = Number(b.dataset.pos);
        snap = null;
        paintLeft();
        paintRight();
        void readPosition();
      };
    for (const b of left.querySelectorAll<HTMLButtonElement>("[data-peek]")) b.onclick = () => peekPosition(Number(b.dataset.peek));
    left.querySelector<HTMLButtonElement>("[data-open]")!.onclick = () => openPosition();
  }

  /** A quick look at one position without leaving the one on screen: its Aave figures, its rescue, and
   *  links to open it here, on the explorer, or to watch its rescue. Read once when opened. */
  function peekPosition(pid: number) {
    const p = (positions ?? []).find((x) => x.id === pid);
    const m = markets?.find((x) => x.id === p?.market_id);
    if (!p || !m) return;
    const chain = chainKeyOf(m.chain_id);
    const c = chainByKey(chain);
    const rid = p.active_auction ?? p.open_rescues[0] ?? null;
    const d = document.createElement("dialog");
    d.className = "st-bw-dialog st-bw-peek";
    d.setAttribute("aria-label", `Position #${p.id}`);
    // the frame paints once, at once (the tiles stand ready with dashes and a READING lamp); only the
    // figures change when the chain answers, each flipping in
    const tiles = (v: { coll: string; debt: string; hf: number | null; fall: number | null; eth: string } | null) => `<div class="st-bw-tiles st-bw-peektiles${v ? " is-read" : ""}">
        <div class="st-bw-tile"><span class="st-label">COLLATERAL</span><strong>${v ? v.coll : "—"}</strong></div>
        <div class="st-bw-tile"><span class="st-label">DEBT</span><strong>${v ? v.debt : "—"}</strong></div>
        <div class="st-bw-tile st-bw-tile--hf is-${hfBand(v?.hf ?? null)}"><span class="st-label">HEALTH</span><strong>${v && v.hf !== null ? v.hf.toFixed(2) : "—"}</strong><small>${!v ? "&nbsp;" : v.hf === null ? "no debt" : v.fall !== null ? `ETH can fall ${v.fall.toFixed(1)}%` : ""}</small></div>
        <div class="st-bw-tile"><span class="st-label">ETH FOR GAS</span><strong>${v ? v.eth : "—"}</strong></div>
      </div>`;
    d.innerHTML = `<div class="st-bw-fundhead"><div class="st-label">POSITION #${p.id} · ${esc((c?.name ?? "").toUpperCase())}</div><button class="st-icon-btn" data-x aria-label="Close">${icon("close", 16)}</button></div>
      <p class="st-mono st-bw-addr">${esc(p.evm_address)}</p>
      <div data-peekbody>${tiles(null)}<p class="st-bw-reading"><span class="st-bw-lamp" aria-hidden="true"></span>READING ${esc((c?.name ?? "the chain").toUpperCase())}</p></div>
      <div class="st-bw-peekacts">
        <button class="st-bw-btn st-cut" data-go>OPEN THIS POSITION</button>
        ${rid !== null ? `<a class="st-bw-btn st-bw-btn--ghost st-cut" href="${rescueWatchHref(net, BORROW_NET[net].contract, rid, p.active_auction !== null ? "auction" : "open")}">WATCH RESCUE #${rid}</a>` : ""}
        ${c?.explorer ? `<a class="st-textlink" href="https://${c.explorer.host}/address/${p.evm_address}" target="_blank" rel="noopener">${esc(c.explorer.label)}${icon("external", 12)}</a>` : ""}
        <a class="st-textlink" href="${aaveUrl(chain)}" target="_blank" rel="noopener">Aave${icon("external", 12)}</a>
      </div>`;
    d.querySelector<HTMLButtonElement>("[data-x]")!.onclick = () => d.close();
    d.querySelector<HTMLButtonElement>("[data-go]")!.onclick = () => {
      d.close();
      left.querySelector<HTMLButtonElement>(`[data-pos="${p.id}"]`)?.click();
    };
    const body = (html: string) => {
      const b = d.querySelector<HTMLElement>("[data-peekbody]");
      if (b) b.innerHTML = html;
    };
    d.addEventListener("close", () => d.parentNode?.removeChild(d));
    dialogBehaviour(d, () => d.close());
    document.body.appendChild(d);
    d.showModal();
    // read after the dialog's first frame, so it is on screen before any network work starts
    requestAnimationFrame(() =>
      void Promise.all([accountData(chain, m.pool, p.evm_address), nativeBalance(chain, p.evm_address)]).then(
        ([a, eth]) => {
          if (!d.open) return;
          const hf = a.debtBase === 0n ? null : Number(a.hfWad) / 1e18;
          body(`${tiles({ coll: `$${(Number(a.collateralBase) / 1e8).toFixed(2)}`, debt: `$${(Number(a.debtBase) / 1e8).toFixed(2)}`, hf, fall: hf ? (1 - 1 / hf) * 100 : null, eth: fmt(eth, 18, 4) })}
            ${p.active_auction !== null ? `<p class="st-bw-alert is-exposure">Rescue auction #${p.active_auction} is open: stewards are bidding to top it up.</p>` : p.open_rescues.length ? `<p class="st-bw-alert is-exposure">A claim is open on rescue #${p.open_rescues[0]}: withdrawals wait for the buy-back.</p>` : `<p class="st-bw-quiet">No rescue open. Read at ${new Date().toLocaleTimeString()}.</p>`}`);
        },
        () => d.open && body(`${tiles(null)}<p class="st-bw-quiet">${esc(c?.name ?? "The chain")} didn't answer. Open the position to keep trying.</p>`),
      ),
    );
  }

  /** One button per chain. A chain with several markets (Sepolia: LINK/DAI, WBTC/DAI, WETH/USDC) shows
   *  them underneath once it is picked. Picking a chain opens the market of your newest position there,
   *  else its first market. */
  function chainPicker(ms: NonNullable<typeof markets>): string {
    const chains = [...new Set(ms.map((m) => m.chain_id))];
    const cur = ms.find((m) => m.id === marketId)?.chain_id;
    const fam = (k?: string) => (k === "base" || k === "base-sepolia" ? "base" : k === "arbitrum" || k === "arbitrum-sepolia" ? "arbitrum" : "ethereum");
    const pair = (m: Market) => `${knownSymbol(m.collateral) ?? "?"} / ${knownSymbol(m.debt) ?? "?"}`;
    const btns = chains.map((id) => {
      const ch = chainById(id);
      const here = ms.filter((m) => m.chain_id === id);
      const mineHere = (positions ?? []).filter((p) => here.some((m) => m.id === p.market_id)).sort((a, b) => b.id - a.id)[0];
      const go = mineHere?.market_id ?? here[0].id;
      const on = id === cur;
      return `<button class="st-bw-chain st-bw-chain--${fam(ch?.key)}${on ? " is-on" : ""}" data-market="${on ? marketId : go}" aria-pressed="${on}">${icon((ch?.icon ?? "ethereum") as IconName, 16)}<span>${esc(ch?.name ?? `chain ${id}`)}</span>${here.length > 1 ? `<small class="st-bw-chain-n">${here.length} markets</small>` : ""}</button>`;
    });
    const sub = ms.filter((m) => m.chain_id === cur);
    return `<div class="st-bw-chains">${btns.join("")}</div>${
      sub.length > 1
        ? `<div class="st-bw-markets" role="group" aria-label="${esc(chainById(cur!)?.name ?? "")} markets"><span class="st-label">MARKET</span>${sub.map((m) => `<button class="st-bw-market" data-market="${m.id}" aria-pressed="${m.id === marketId}">${m.id === marketId ? icon("check", 12) : ""}${esc(pair(m))}</button>`).join("")}</div>`
        : ""
    }`;
  }

  /** One history line. A rescue is bold and opens where it can be watched (its story, or the live board). */
  const histRow = (h: HistRow) => {
    const when = `<time>${h.at ? new Date(h.at).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : ""}</time>`;
    if (h.rescue) {
      const [head, ...rest] = h.text.split(": ");
      return `<li class="is-rescue">${when}<a class="st-bw-histrescue" href="${h.rescue.watch}" title="${esc(h.text)}"><strong>${esc(head)}</strong>${rest.length ? `: ${esc(rest.join(": "))}` : ""}</a><a class="st-bw-watch st-cut" href="${h.rescue.watch}" aria-label="${h.rescue.running ? "Watch" : "Watch again"}: rescue #${h.rescue.id}">${h.rescue.running ? "WATCH LIVE" : "WATCH"}</a></li>`;
    }
    return `<li>${when}<span title="${esc(h.text)}">${esc(h.text)}</span>${h.href ? link(h.href, h.hrefLabel ?? "link") : ""}</li>`;
  };

  // ── right: the Aave position ──
  function paintRight() {
    const m = market();
    const p = (positions ?? []).find((x) => x.id === selected);
    const hb = root.querySelector<HTMLElement>("[data-histbox]");
    if (!account) {
      if (hb) hb.innerHTML = "";
      return void (right.innerHTML = "");
    }
    if ((positions === null || markets === null) && !p) {
      if (hb) hb.innerHTML = "";
      right.innerHTML = `<div class="st-bw-card st-bw-pos-card" aria-busy="true"><div class="st-bw-cardhead st-bw-cardhead--pos"><span class="st-bw-aave">AAVE</span><span>POSITION</span></div><div class="st-ghosts" aria-hidden="true"><div class="st-ghost-row"><i class="st-ghost" style="--h:20px"></i></div><div class="st-ghost-grid">${'<i class="st-ghost" style="--h:84px"></i>'.repeat(4)}</div><div class="st-ghost-row st-ghost-buttons">${'<i class="st-ghost" style="--h:44px"></i>'.repeat(4)}</div></div></div>`;
      return;
    }
    if (!p || !m) {
      if (hb) hb.innerHTML = "";
      right.innerHTML = `<div class="st-bw-card st-bw-pos-card"><div class="st-bw-cardhead st-bw-cardhead--pos"><span class="st-bw-aave">AAVE</span><span>POSITION</span></div><p class="st-bw-quiet">Open a position, or pick one on the left.</p></div>`;
      return;
    }
    const chain = chainKeyOf(m.chain_id);
    const cname = chainById(m.chain_id)?.name ?? chain;
    const s = snap && snap.q.id === p.id ? snap : null;
    const band = hfBand(s?.hf ?? null);
    const fall = s?.hf ? (1 - 1 / s.hf) * 100 : null;
    const hasColl = !!s && s.collateralBase >= 1_000_000n; // ≥ $0.01: Aave leaves interest dust after a full withdrawal
    const next = !s ? "" : !hasColl ? (s.eth > gasReserveWei(chain) || s.coll > 0n ? "supply" : "fund") : s.claims.length ? "buyback" : s.debtBase === 0n ? "borrow" : "";
    const hint = { fund: "Next: fund the position with ETH.", supply: "Next: supply the ETH to Aave as collateral.", borrow: "Next: borrow USDC against it.", buyback: "A rescue topped up your collateral: buy back the claims before the window ends.", "": "" }[next];
    const held = !!s?.q.pending;
    const gw = !!m.ext?.gateway;
    const why: Record<string, string> = s
      ? {
          fund: "",
          supply: s.eth > gasReserveWei(chain) || s.coll > 0n ? "" : "Nothing to supply yet: fund the position first (it keeps a little ETH for its own gas).",
          borrow: s.claims.length ? "A claim is open: buy it back first." : s.collateralBase > 0n ? "" : "Supply collateral first.",
          repay: s.claims.length ? "A claim is open: while it is, USDC sent to the position counts as a buy-back. Use Buy back." : s.debtBase > 0n ? "" : "No debt to repay.",
          withdraw: s.claims.length ? "A claim is open: withdrawals are locked until it's bought back or settled." : s.aBal > 0n ? "" : "No collateral in Aave.",
          buyback: s.claims.length ? "" : "No open claim: there is nothing to buy back.",
          close: s.claims.length ? "A claim is open: buy it back first." : s.collateralBase > 0n || s.debtBase > 0n || s.eth > 0n || s.debtHeld > 0n ? "" : "Nothing left in this position.",
        }
      : {};
    const btn = (k: string, label: string, enabled: boolean, ghost = false) => {
      const reason = readOnly() ? "Read only: connect this account's wallet to act." : held ? "A transaction is waiting for the keeper to confirm it." : enabled ? "" : why[k] || "Not available right now.";
      return `<span class="st-bw-btnwrap"${reason ? ` title="${esc(reason)}"` : ""}><button class="st-bw-btn${ghost ? " st-bw-btn--ghost" : ""}${next === k ? " is-next" : ""} st-cut" data-act="${k}" ${reason ? `disabled aria-describedby="why-${k}"` : ""}>${label}</button>${reason ? `<span class="st-bw-sr" id="why-${k}">${esc(reason)}</span>` : ""}</span>`;
    };
    right.innerHTML = `<div class="st-bw-card st-bw-pos-card">
      <div class="st-bw-cardhead st-bw-cardhead--pos"><span class="st-bw-aave">AAVE</span><span>POSITION #${p.id} · ${esc(cname.toUpperCase())}</span></div>
      <div class="st-bw-posaddr"><span class="st-mono">${esc(p.evm_address)}</span>
        <a class="st-bw-aavelink" href="${aaveUrl(chain)}" target="_blank" rel="noopener">Aave${icon("external", 12)}</a>
        <button class="st-bw-help" data-help aria-expanded="${helpOpen}" aria-label="How to see this position on Aave">?</button></div>
      <div class="st-bw-helptext" ${helpOpen ? "" : "hidden"}>This is the Aave position's own address, held by the Stead contract (not your home address). To see it on Aave: open Aave, choose <strong>Connect wallet</strong> then <strong>Watch wallet</strong>, and paste this address.${net === "testnet" ? " For Base Sepolia, switch on <strong>Testnet mode</strong> in Aave's settings first." : ""}</div>
      ${s ? `<div class="st-bw-tiles">
        <div class="st-bw-tile"><span class="st-label">COLLATERAL</span><strong>$${(Number(s.collateralBase) / 1e8).toFixed(2)}</strong></div>
        <div class="st-bw-tile"><span class="st-label">DEBT</span><strong>$${(Number(s.debtBase) / 1e8).toFixed(2)}</strong></div>
        <div class="st-bw-tile st-bw-tile--hf is-${band}"><span class="st-label">HEALTH</span><strong>${s.hf === null ? "—" : s.hf.toFixed(2)}</strong><small>${s.hf === null ? "no debt" : fall !== null ? `ETH can fall ${fall.toFixed(1)}%` : ""}</small></div>
        <div class="st-bw-tile"><span class="st-label">ETH FOR GAS</span><strong>${fmt(s.eth, 18, 4)}</strong></div>
      </div>
      ${s.hf !== null ? `<div class="st-bw-hfbar" role="img" aria-label="Health ${s.hf.toFixed(2)}"><span class="z1"></span><span class="z2"></span><span class="z3"></span><span class="z4"></span><i style="left:${Math.min(100, ((Math.min(s.hf, 2) - 1) / 1) * 100).toFixed(1)}%"></i></div>` : ""}
      ${s.q.active_auction !== null ? `<p class="st-bw-alert is-exposure">Rescue auction #${s.q.active_auction} is open: stewards are bidding to top up your collateral.</p>` : ""}
      ${s.claims.length ? `<p class="st-bw-alert is-exposure">Open claims: ${s.claims.map((x) => `${esc(x.id)} (${fmt(BigInt(x.c.owed_units), m.collateral_decimals)} WETH)`).join(", ")}.</p>` : ""}
      ${s.q.pending ? `<p class="st-bw-alert">A transaction is waiting for the keeper to confirm it on the contract. Actions are held until then.</p>` : hint ? `<p class="st-bw-hint">${esc(hint)}</p>` : ""}
      <div class="st-bw-actions">
        ${btn("fund", "FUND", true)}
        ${btn("supply", "SUPPLY", s.eth > gasReserveWei(chain) || s.coll > 0n)}
        ${btn("borrow", "BORROW", s.collateralBase > 0n && !s.claims.length)}
        ${btn("repay", "REPAY", s.debtBase > 0n && !s.claims.length)}
        ${btn("withdraw", "WITHDRAW", s.aBal > 0n && !s.claims.length)}
        ${btn("buyback", "BUY BACK", s.claims.length > 0)}
        ${btn("close", "CLOSE", (s.collateralBase > 0n || s.debtBase > 0n || s.eth > 0n || s.debtHeld > 0n) && !s.claims.length, true)}
      </div>
      <p class="st-bw-err" data-actmsg hidden></p>
      <div class="st-bw-borrow" ${borrowOpen ? "" : "hidden"}>
        <label class="st-bw-field"><span class="st-label">BORROW</span><span class="st-bw-amt"><input type="text" inputmode="decimal" placeholder="0.00" value="${esc(borrowAmt)}" data-bamt><b>USDC</b></span></label>
        <div class="st-bw-quick" data-quick></div>
        <p class="st-bw-hfafter" data-hfafter></p>
        <button class="st-bw-btn st-cut" data-borrowgo disabled>BORROW AND SEND TO MY HOME</button>
      </div>
      <div class="st-bw-borrow" data-rpanel ${repayOpen ? "" : "hidden"}>
        <label class="st-bw-field"><span class="st-label">REPAY FROM YOUR HOME ADDRESS</span><span class="st-bw-amt"><input type="text" inputmode="decimal" placeholder="0.00" value="${esc(repayAmt)}" data-ramt><b>USDC</b></span></label>
        <div class="st-bw-quick" data-rquick></div>
        <p class="st-bw-hfafter" data-rafter></p>
        <button class="st-bw-btn st-cut" data-rgo disabled>REPAY</button>
      </div>
      <div class="st-bw-borrow" data-wpanel ${withdrawOpen ? "" : "hidden"}>
        <label class="st-bw-field"><span class="st-label">WITHDRAW COLLATERAL TO YOUR HOME ADDRESS</span><span class="st-bw-amt"><input type="text" inputmode="decimal" placeholder="0.000" value="${esc(withdrawAmt)}" data-wamt><b>${gw ? "ETH" : "WETH"}</b></span></label>
        <div class="st-bw-quick" data-wquick></div>
        <p class="st-bw-hfafter" data-wafter></p>
        <button class="st-bw-btn st-cut" data-wgo disabled>WITHDRAW TO MY HOME</button>
      </div>
      <p class="st-bw-quiet">${readOnly() ? "Viewing as this account, read only. " : ""}Read from ${esc(cname)} and the contract, ${new Date().toLocaleTimeString()}.</p>` : `<p class="st-bw-quiet">Reading the position…</p>`}
    </div>
`;
    root.querySelector<HTMLElement>("[data-histbox]")!.innerHTML = `<div class="st-bw-card st-bw-hist">
      <div class="st-label">HISTORY · POSITION #${p.id}</div>
      ${hist === null || histFor !== p.id ? `<p class="st-reading st-reading--inline"><span class="st-reading-lamp" aria-hidden="true"></span>Reading the history</p>` : hist.length ? `<ol class="st-bw-histlist">${hist.slice(0, histAll ? 200 : 6).map(histRow).join("")}</ol>${hist.length > 6 ? `<button class="st-bw-btn st-bw-btn--ghost st-cut" data-histmore>${histAll ? "SHOW LESS" : `SHOW ALL ${hist.length}`}</button>` : ""}` : `<p class="st-bw-quiet">Nothing yet.</p>`}
    </div>`;
    root.querySelector<HTMLButtonElement>("[data-histmore]")?.addEventListener("click", () => {
      histAll = !histAll;
      paintRight();
    });
    right.querySelector<HTMLButtonElement>("[data-help]")!.onclick = () => {
      helpOpen = !helpOpen;
      paintRight();
    };
    if (s && !readOnly() && !held) wireActions(p, m, s);
  }

  function wireActions(p: Position, m: Market & { ext: MarketExt | null }, s: Snapshot) {
    const chain = chainKeyOf(m.chain_id);
    const say = (msg: string) => {
      const el = right.querySelector<HTMLElement>("[data-actmsg]");
      if (el) {
        el.textContent = msg;
        el.hidden = !msg;
      }
    };
    /** Every button's action: a failure is said in plain words, never swallowed. */
    const guard = (fn: () => unknown) => async () => {
      say("");
      try {
        await fn();
      } catch (e) {
        say(`That didn't start: ${(e as Error).message.slice(0, 240)}`);
        console.error(e);
      }
    };
    const raw = (n: string) => right.querySelector<HTMLButtonElement>(`[data-act="${n}"]`)!;
    const act = (n: string) => ({
      set onclick(fn: () => unknown) {
        raw(n).onclick = guard(fn);
      },
    });
    const acct = account!;
    const hm = home!;
    const q = s.q;
    const gateway = !!m.ext?.gateway;
    const done = () => void quietRefresh();
    act("fund").onclick = () => openFund({ net, account: acct, position: q, market: m, chain, onDone: done, home: hm });
    act("supply").onclick = () => {
      const amount = s.eth - gasReserveWei(chain);
      runSteps(
        "Supply to Aave",
        gateway
          ? [positionStep(net, acct, q, m, "deposit_eth", { type: "deposit_eth", amount: String(amount) }, `Supply ${fmt(amount, 18)} ETH`, `Through Aave's ETH gateway, for the position. ${fmt(gasReserveWei(chain), 18)} ETH stays for its gas.`)]
          : [
              positionStep(net, acct, q, m, "approve", { type: "approve", token: "collateral", amount: "max" }, "Approve WETH to Aave", "The position lets the Pool take its WETH."),
              positionStep(net, acct, q, m, "supply", { type: "supply", amount: String(s.coll) }, `Supply ${fmt(s.coll, 18)} WETH`, "For the position."),
            ],
        done,
      );
    };
    act("borrow").onclick = () => {
      borrowOpen = !borrowOpen;
      withdrawOpen = false;
      paintRight();
    };
    act("withdraw").onclick = () => {
      withdrawOpen = !withdrawOpen;
      borrowOpen = repayOpen = false;
      paintRight();
    };
    act("repay").onclick = () => {
      repayOpen = !repayOpen;
      borrowOpen = withdrawOpen = false;
      paintRight();
    };
    try {
      // repay part or all of the debt, from the home address's USDC (allowed while a claim is open too)
      const rIn = right.querySelector<HTMLInputElement>("[data-ramt]")!;
      const rGo = right.querySelector<HTMLButtonElement>("[data-rgo]")!;
      const all = debtWithMargin(s.debtUnits);
      const can = s.homeUsdc + s.debtHeld;
      const rUnits = () => {
        try {
          return parseUnits(rIn.value || "0", m.debt_decimals);
        } catch {
          return -1n;
        }
      };
      const show = () => {
        repayAmt = rIn.value;
        const u = rUnits();
        const out = right.querySelector<HTMLElement>("[data-rafter]")!;
        if (u < 0n) return void ((out.textContent = "Enter an amount like 10 or 10.5"), (rGo.disabled = true));
        const hf = hfAfterRepay(s.collateralBase, s.debtBase, s.ltBps, u, 100_000_000n, m.debt_decimals);
        out.className = `st-bw-hfafter is-${hfBand(hf)}`;
        out.innerHTML = u === 0n
          ? `Debt about <strong>${fmt(all, m.debt_decimals, 2)} USDC</strong>; your home address holds ${fmt(s.homeUsdc, m.debt_decimals, 2)} USDC.`
          : hf === null ? `Repays the whole debt.` : `Health after: <strong>${hf.toFixed(2)}</strong>`;
        rGo.disabled = !(u > 0n && u <= can);
        if (u > can) out.innerHTML += ` · <span class="st-bw-errinline">your home address holds ${fmt(s.homeUsdc, m.debt_decimals, 2)} USDC: deposit more first</span>`;
      };
      right.querySelector<HTMLElement>("[data-rquick]")!.innerHTML = [25, 50, 75, 100].map((pc) => `<button class="st-bw-chainbtn" data-rpc="${pc}">${pc === 100 ? "ALL" : `${pc}%`}</button>`).join("");
      for (const b2 of right.querySelectorAll<HTMLButtonElement>("[data-rpc]"))
        b2.onclick = () => {
          const v = b2.dataset.rpc === "100" ? all : (all * BigInt(b2.dataset.rpc!)) / 100n;
          rIn.value = formatUnits(v > can ? can : v, m.debt_decimals);
          show();
        };
      rIn.oninput = show;
      show();
      rGo.onclick = () => {
        const u = rUnits();
        if (!(u > 0n && u <= can)) return;
        repayOpen = false;
        repayAmt = "";
        const full = u >= all;
        const plan = repayPlan(u, s.debtHeld, s.homeUsdc);
        const steps: Step[] = [];
        if (plan.send > 0n) steps.push(homeStep(net, acct, hm, chain, () => ({ kind: "erc20", token: m.debt, to: q.evm_address, amount: plan.send }), homeGas("erc20", chain), `Send ${fmt(plan.send, m.debt_decimals, 2)} USDC to the position`, "From your home address.", q.id));
        steps.push(positionStep(net, acct, q, m, "approve", { type: "approve", token: "debt", amount: "max" }, "Approve USDC to Aave", "So the repay can take it."));
        steps.push(positionStep(net, acct, q, m, "repay", { type: "repay", amount: full ? "max" : { exact: String(u) } }, full ? "Repay the whole debt" : `Repay ${fmt(u, m.debt_decimals, 2)} USDC`, full ? "Aave takes exactly what is owed; anything over stays at the position (Close moves it home)." : "Aave reduces the debt by this amount."));
        runSteps("Repay", steps, done);
      };
    } catch (e) {
      say(`Repay isn't ready: ${(e as Error).message}`);
    }
    try {
      // withdraw part (or, without debt, all) of the collateral to the home address
      const wIn = right.querySelector<HTMLInputElement>("[data-wamt]")!;
      const wGo = right.querySelector<HTMLButtonElement>("[data-wgo]")!;
      const unitPrice = s.aBal > 0n ? (s.collateralBase * 10n ** BigInt(m.collateral_decimals)) / s.aBal : 0n;
      const wMax = maxWithdraw(s.collateralBase, s.debtBase, s.ltBps, s.aBal, unitPrice, m.collateral_decimals, minBorrowHf(net));
      const wUnits = () => {
        try {
          return parseUnits(wIn.value || "0", m.collateral_decimals);
        } catch {
          return -1n;
        }
      };
      const show = () => {
        withdrawAmt = wIn.value;
        const u = wUnits();
        const out = right.querySelector<HTMLElement>("[data-wafter]")!;
        if (u < 0n) return void ((out.textContent = "Enter an amount like 0.01"), (wGo.disabled = true));
        const hf = hfAfterWithdraw(s.collateralBase, s.debtBase, s.ltBps, u, unitPrice, m.collateral_decimals);
        out.className = `st-bw-hfafter is-${hfBand(hf)}`;
        out.innerHTML = u === 0n
          ? `You can withdraw up to <strong>${fmt(wMax, m.collateral_decimals, 5)} ${gateway ? "ETH" : "WETH"}</strong>${s.debtBase > 0n ? ` (health stays at ${minBorrowHf(net).toFixed(2)} or more)` : " (no debt: all of it)"}.`
          : hf === null ? `No debt: the health stays clear.` : `Health after: <strong>${hf.toFixed(2)}</strong> · ETH could fall ${((1 - 1 / hf) * 100).toFixed(1)}% before liquidation`;
        wGo.disabled = !(u > 0n && u <= wMax);
        if (u > wMax) out.innerHTML += ` · <span class="st-bw-errinline">more than ${fmt(wMax, m.collateral_decimals, 5)} would take health under ${minBorrowHf(net).toFixed(2)}</span>`;
      };
      right.querySelector<HTMLElement>("[data-wquick]")!.innerHTML = [25, 50, 75, 100].map((pc) => `<button class="st-bw-chainbtn" data-wpc="${pc}">${pc === 100 ? (s.debtBase > 0n ? "MAX SAFE" : "ALL") : `${pc}%`}</button>`).join("");
      for (const b2 of right.querySelectorAll<HTMLButtonElement>("[data-wpc]"))
        b2.onclick = () => {
          const v = b2.dataset.wpc === "100" ? wMax : (wMax * BigInt(b2.dataset.wpc!)) / 100n;
          wIn.value = formatUnits(v, m.collateral_decimals);
          show();
        };
      wIn.oninput = show;
      show();
      wGo.onclick = () => {
        const u = wUnits();
        if (!(u > 0n && u <= wMax)) return;
        withdrawOpen = false;
        withdrawAmt = "";
        runSteps(
          "Withdraw collateral",
          gateway
            ? [
                positionStep(net, acct, q, m, "approve_gateway", { type: "approve_gateway", amount: String(u) }, `Approve exactly ${fmt(u, 18, 6)} aWETH to Aave's gateway`, "The one approval the contract allows for the aToken: to the gateway only, for this amount only."),
                positionStep(net, acct, q, m, "withdraw_eth", { type: "withdraw_eth", amount: String(u) }, `Withdraw ${fmt(u, 18, 6)} ETH to your home address`, `${short(hm)}: the contract sends it to your registered home address only.`),
              ]
            : [positionStep(net, acct, q, m, "withdraw", { type: "withdraw", amount: { exact: String(u) } }, `Withdraw ${fmt(u, 18, 6)} WETH to your home address`, `${short(hm)}.`)],
          done,
        );
      };
    } catch (e) {
      say(`Withdraw isn't ready: ${(e as Error).message}`);
    }
    const bIn = right.querySelector<HTMLInputElement>("[data-bamt]")!;
    const bGo = right.querySelector<HTMLButtonElement>("[data-borrowgo]")!;
    const max = maxBorrow(s.collateralBase, s.debtBase, s.ltBps, 100_000_000n, m.debt_decimals, minBorrowHf(net));
    const units = () => {
      try {
        return parseUnits(bIn.value || "0", m.debt_decimals);
      } catch {
        return -1n;
      }
    };
    const showAfter = () => {
      borrowAmt = bIn.value;
      const u = units();
      const out = right.querySelector<HTMLElement>("[data-hfafter]")!;
      if (u < 0n) return void ((out.textContent = "Enter an amount like 25 or 25.5"), (bGo.disabled = true));
      const hf = hfAfterBorrow(s.collateralBase, s.debtBase, s.ltBps, u, 100_000_000n, m.debt_decimals);
      const band = hfBand(hf);
      out.className = `st-bw-hfafter is-${band}`;
      out.innerHTML = u === 0n ? `You can borrow up to <strong>${fmt(max, m.debt_decimals, 2)} USDC</strong> (health stays at ${minBorrowHf(net).toFixed(2)} or more). Under 1.15 a rescue opens: stewards top up the collateral for a premium.` : `Health after: <strong>${hf === null ? "—" : hf.toFixed(2)}</strong>${hf ? ` · ETH could fall ${((1 - 1 / hf) * 100).toFixed(1)}% before liquidation` : ""}`;
      bGo.disabled = !(u > 0n && u <= max);
      if (u > 0n && u <= max && hf !== null && hf < 1.15) out.innerHTML += ` · <span class="st-bw-errinline">under the 1.15 trigger: a rescue opens and its premium is yours to pay at buy-back</span>`;
      if (u > max) out.innerHTML += ` · <span class="st-bw-errinline">more than ${fmt(max, m.debt_decimals, 2)} USDC would take health under ${minBorrowHf(net).toFixed(2)}</span>`;
    };
    right.querySelector<HTMLElement>("[data-quick]")!.innerHTML = [25, 50, 75, 100].map((pc) => `<button class="st-bw-chainbtn" data-pc="${pc}">${pc === 100 ? "MAX" : `${pc}%`}</button>`).join("");
    for (const q2 of right.querySelectorAll<HTMLButtonElement>("[data-pc]"))
      q2.onclick = () => {
        bIn.value = formatUnits((max * BigInt(q2.dataset.pc!)) / 100n, m.debt_decimals).replace(/(\.\d{2})\d+$/, "$1");
        showAfter();
      };
    bIn.oninput = showAfter;
    showAfter();
    bGo.onclick = () => {
      const u = units();
      if (!(u > 0n && u <= max)) return;
      borrowOpen = false;
      borrowAmt = "";
      const hf = hfAfterBorrow(s.collateralBase, s.debtBase, s.ltBps, u, 100_000_000n, m.debt_decimals);
      runSteps(
        "Borrow USDC",
        [
          positionStep(net, acct, q, m, "borrow", { type: "borrow", amount: String(u) }, `Borrow ${fmt(u, m.debt_decimals, 2)} USDC`, `Health after: ${hf?.toFixed(2) ?? "—"}.`),
          positionStep(net, acct, q, m, "transfer_debt", { type: "transfer_debt", amount: String(u) }, "Send it to your home address", `${short(hm)}. Moved now: while a claim is open the position may only repay or supply.`),
        ],
        done,
      );
    };
    act("buyback").onclick = async () => {
      const held = await tokenBalance(chain, m.collateral, q.evm_address);
      const { owed, send } = buybackSend(s.claims.map((x) => x.c), held);
      const wrapped = await tokenBalance(chain, m.collateral, hm);
      const steps: Step[] = [];
      if (wrapped < send) steps.push(homeStep(net, acct, hm, chain, () => ({ kind: "wrap", weth: m.collateral, value: send - wrapped }), 60_000n, `Wrap ${fmt(send - wrapped, 18)} ETH`, "Your home address turns ETH into WETH.", q.id));
      steps.push(homeStep(net, acct, hm, chain, () => ({ kind: "erc20", token: m.collateral, to: q.evm_address, amount: send }), homeGas("erc20", chain), `Send ${fmt(send, 18)} WETH to the position`, `Exactly what the claims are owed (${fmt(owed, 18)} WETH). The contract then pays each steward and closes the claims.`, q.id));
      runSteps("Buy back", steps, done);
    };
    act("close").onclick = () => {
      const steps: Step[] = [];
      if (s.debtBase > 0n) {
        const want = debtWithMargin(s.debtUnits);
        const plan = repayPlan(want, s.debtHeld, s.homeUsdc);
        if (!plan.ok) {
          runSteps("Close the position", [{ title: "Not enough USDC at your home address", detail: `The debt is about ${fmt(want, m.debt_decimals, 2)} USDC; your home address holds ${fmt(s.homeUsdc, m.debt_decimals, 2)}. Deposit ${fmt(plan.missing, m.debt_decimals, 2)} USDC to it (Deposit or withdraw), then close. Nothing was sent.`, run: async () => { throw new Error(`${fmt(plan.missing, m.debt_decimals, 2)} USDC short`); } }], done);
          return;
        }
        if (plan.send > 0n) steps.push(homeStep(net, acct, hm, chain, () => ({ kind: "erc20", token: m.debt, to: q.evm_address, amount: plan.send }), homeGas("erc20", chain), `Send ${fmt(plan.send, m.debt_decimals, 2)} USDC to the position`, "From your home address: the debt and a hair for the interest until the repay lands (any extra comes back).", q.id));
        steps.push(positionStep(net, acct, q, m, "approve", { type: "approve", token: "debt", amount: "max" }, "Approve USDC to Aave", "So the repay can take it."));
        steps.push(positionStep(net, acct, q, m, "repay", { type: "repay", amount: "max" }, "Repay the whole debt", "Aave takes exactly what is owed."));
      }
      if (s.collateralBase > 0n && gateway && m.ext?.a_collateral) {
        steps.push({
          title: "Withdraw the collateral as ETH",
          detail: "To your home address only, through Aave's gateway (exact approval, then the withdrawal).",
          run: async (log) => {
            const a = await tokenBalance(chain, m.ext!.a_collateral!, q.evm_address);
            await positionStep(net, acct, q, m, "approve_gateway", { type: "approve_gateway", amount: String(a) }, "", "").run(log);
            await positionStep(net, acct, q, m, "withdraw_eth", { type: "withdraw_eth", amount: String(a) }, "", "").run(log);
          },
        });
      }
      steps.push({
        title: "Move what's left to your home address",
        detail: "Any USDC from the repay margin, then the gas ETH.",
        run: async (log) => {
          const usdc = await tokenBalance(chain, m.debt, q.evm_address);
          if (usdc > 0n) await positionStep(net, acct, q, m, "transfer_debt", { type: "transfer_debt", amount: String(usdc) }, "", "").run(log);
          const e = await nativeBalance(chain, q.evm_address);
          const keep = BigInt(gasFor("sweep_eth", m).gas_limit) * BigInt(gasFor("sweep_eth", m).max_fee_per_gas) * 2n + 2_000_000_000_000n;
          if (e > keep) await positionStep(net, acct, q, m, "sweep_eth", { type: "sweep_eth", amount: String(e - keep) }, "", "").run(log);
          else log("No gas ETH worth moving.");
        },
      });
      runSteps("Close the position", steps, done);
    };
  }

  function openPosition() {
    if (!account || marketId === null) return;
    const acct = account;
    const steps: Step[] = [
      {
        title: "Register your home address",
        detail: "Once per account: the contract asks the MPC network for it and records it.",
        run: async (log) => {
          const have = await steadView<string | null>(net, "get_home", { account_id: acct });
          if (have) return log(`Already registered: <span class="st-mono">${esc(have)}</span>`);
          const { hash } = await callResult(net, await stead(net, "register_home", {}, 100n), acct);
          log(`Registered: ${link(hash ? BORROW_NET[net].nearExplorer + hash : "", "NEAR transaction")}`);
        },
      },
      {
        title: "Open the Aave position",
        detail: "A new address for the position, held by the contract, paying out to your home address.",
        run: async (log) => {
          const { hash, value } = await callResult<string>(net, await stead(net, "register_position", { market_id: marketId, payout: "home" }, 100n), acct);
          log(`Position at <span class="st-mono">${esc(String(value))}</span>: ${link(hash ? BORROW_NET[net].nearExplorer + hash : "", "NEAR transaction")}`);
        },
      },
    ];
    runSteps("Open a position", steps, () => void quietRefresh(true));
  }

  // ── reads (each one repaints only when it has data: nothing blanks out) ──
  async function readHome() {
    const ch = chainOfMarket();
    if (!home || !ch) return;
    const syms = TOKENS.filter((t) => t.chain === ch);
    const native = await nativeBalance(ch, home).catch(() => 0n);
    const rest = await Promise.all(syms.map((t) => tokenBalance(ch, t.address as Address, home!).catch(() => 0n)));
    if (!alive) return;
    homeBals = [{ symbol: "ETH", value: native, decimals: 18 }, ...syms.map((t, i) => ({ symbol: t.symbol, value: rest[i], decimals: t.decimals }))];
    paintLeft();
  }
  async function readPosition() {
    clearTimeout(timer);
    const p = (positions ?? []).find((x) => x.id === selected);
    const m = market();
    if (!alive || !account || !p || !m) return;
    const chain = chainKeyOf(m.chain_id);
    try {
      const q = await steadView<Position>(net, "get_position", { position_id: p.id });
      const aTok = m.ext?.a_collateral ?? (await aTokenOf(chain, m.pool, m.collateral));
      const homeUsdc = home ? await tokenBalance(chain, m.debt, home).catch(() => 0n) : 0n;
      const debtUnits = await tokenBalance(chain, await debtTokenOf(chain, m.pool, m.debt), q.evm_address);
      const [eth, d, coll, debtHeld, aBal] = await Promise.all([nativeBalance(chain, q.evm_address), accountData(chain, m.pool, q.evm_address), tokenBalance(chain, m.collateral, q.evm_address), tokenBalance(chain, m.debt, q.evm_address), tokenBalance(chain, aTok, q.evm_address)]);
      const claims: { id: string; c: Claim }[] = [];
      for (const rid of q.open_rescues) {
        const r = await steadView<{ members: { claim_id: string }[] }>(net, "get_rescue", { rescue_id: rid });
        for (const mem of r.members) {
          const c = await steadView<Claim | null>(net, "get_claim", { token_id: mem.claim_id });
          if (c && c.status === "open") claims.push({ id: mem.claim_id, c });
        }
      }
      if (!alive || selected !== p.id) return;
      if (histFor !== p.id || Date.now() - histAt > 60_000) void readHistory(p.id, chain, q.evm_address);
      snap = { debtUnits, homeUsdc, aTok, aBal, q: { ...q, id: p.id }, eth, collateralBase: d.collateralBase, debtBase: d.debtBase, ltBps: d.ltBps, hf: d.debtBase === 0n ? null : Number(d.hfWad) / 1e18, coll, debtHeld, claims };
      if (!right.querySelector(".st-bw-borrow input:focus")) paintRight();
      syncBoard(q.active_auction ?? q.open_rescues[0] ?? null);
    } catch {
      /* a slow RPC: keep what's on screen and try again */
    }
    timer = setTimeout(() => void readPosition(), 20_000);
  }

  let histAt = 0;
  async function readHistory(pid: number, chain: ChainKey, addr: Address) {
    histAt = Date.now();
    const [c, r] = await Promise.all([chainHistory(chain, addr, home), rescueHistory(net, pid)]);
    if (!alive || selected !== pid) return;
    const b = browserHistory(net, pid);
    // the explorer's rows are the record; this browser's rows add the NEAR side of what was signed here
    hist = [...(c ?? []), ...r, ...b].sort((x, y) => y.at - x.at);
    if (c === null) hist.push({ at: 0, text: "The explorer couldn't be reached: showing what this browser recorded and the contract's rescues.", from: "browser" });
    histFor = pid;
    if (!right.querySelector(".st-bw-borrow input:focus")) paintRight();
  }
  // the live board (the bid ladder, gauge and journal), mounted once per rescue and kept across repaints
  let boardKey = "";
  let boardStop: (() => void) | null = null;
  function syncBoard(rid: number | null) {
    const box = root.querySelector<HTMLElement>("[data-boardbox]");
    if (!box) return;
    const key = rid === null ? "" : `${BORROW_NET[net].contract}#${rid}`;
    if (key === boardKey) return;
    boardStop?.();
    boardStop = null;
    boardKey = key;
    box.innerHTML = "";
    if (!key) return;
    if (net === "mainnet") {
      // the live feed follows the testnet contracts live; mainnet rescues are recorded when they end
      box.innerHTML = `<div class="st-bw-card"><div class="st-label">RESCUE #${rid} · LIVE</div><p class="st-bw-quiet">Mainnet rescues appear on the board once they end: <a class="st-textlink" href="?replay=mainnet-${rid}#/live">replay rescue #${rid}</a> (available a few minutes after it ends). The alerts above follow it as it happens.</p></div>`;
      return;
    }
    box.innerHTML = `<div class="st-bw-card st-bw-boardcard"><div class="st-label">RESCUE #${rid} · LIVE BOARD</div><div data-board></div></div>`;
    void import("../board/live").then((m) => {
      if (boardKey !== key || !alive) return;
      boardStop = m.mountLive(box.querySelector<HTMLElement>("[data-board]")!, () => {}, "live", (r) => r.key === key);
    });
  }
  /** The market and position to show: ?market=/?pos= when given, else the first market with Aave's
   *  gateway and the position with a rescue under way, else the newest one there. */
  function pickDefaults(ms: NonNullable<typeof markets>, ps: Position[]) {
    // ?market=<id> (a link from Protect a position for one chain); else the first market with Aave's gateway
    const askedMarket = qs.has("market") ? Number(qs.get("market")) : NaN;
    if (marketId === null && ms.some((m) => m.id === askedMarket)) marketId = askedMarket;
    if (marketId === null || !ms.some((m) => m.id === marketId)) marketId = (ms.find((m) => m.ext?.gateway) ?? ms[0])?.id ?? null;
    if (selected === null || !ps.some((p) => p.id === selected)) {
      // ?pos=<id>; else a position with a rescue under way; else the newest one holding collateral (or the newest)
      const here = ps.filter((p) => p.market_id === marketId).sort((a, b) => b.id - a.id);
      const asked = Number(qs.get("pos"));
      selected = (qs.has("pos") ? here.find((p) => p.id === asked) : undefined)?.id ?? here.find((p) => p.active_auction !== null || p.open_rescues.length > 0)?.id ?? here[0]?.id ?? null;
    }
  }
  let loadSeq = 0;
  /** Full load (network or account changed). `keep` leaves the current screen up while it reads. */
  async function load(keep = false) {
    const seq = ++loadSeq;
    paintNet();
    const a = await nearAccount();
    account = a && ((net === "mainnet") === a.endsWith(".near") || /^[0-9a-f]{64}$/.test(a)) ? a : viewAs;
    if (!keep) paintLeft();
    if (!account) return void (right.innerHTML = "");
    if (!keep) paintRight(); // the position's outline while the first reads are out
    // what this browser saw last time draws at once; the reads below then replace it
    const kept = recall(net, account);
    if (kept && !keep && markets === null) {
      home = home ?? kept.home;
      markets = kept.markets;
      positions = kept.positions;
      pickDefaults(kept.markets, kept.positions);
      paintLeft();
      paintRight();
      void readHome();
      void readPosition();
    }
    if (!home) home = await homeOf(net, account).catch(() => null);
    const [ms, ps] = await Promise.all([readMarkets(net), readPositions(net, account)]);
    if (seq !== loadSeq || !alive) return;
    remember(net, account, { home, markets: ms, positions: ps });
    markets = ms;
    positions = ps;
    pickDefaults(ms, ps);
    paintLeft();
    paintRight();
    void readHome();
    void readPosition();
  }
  /** After a popup closes: re-read in place (the newest position is picked after opening one). */
  /** load(), retried after a pause when a public RPC is rate-limiting (the screen says so meanwhile). */
  async function loadSafe(keep = false, tries = 0): Promise<void> {
    try {
      await load(keep);
    } catch {
      if (!alive) return;
      const note = root.querySelector<HTMLElement>("[data-netnote]");
      if (note) note.textContent = "NEAR is busy right now: retrying in a few seconds…";
      setTimeout(() => void loadSafe(keep, tries + 1), Math.min(20_000, 3000 * (tries + 1)));
    }
  }
  async function quietRefresh(newest = false) {
    if (newest) selected = null;
    await loadSafe(true);
  }

  const offAccount = onNearAccount(() => void loadSafe());
  if (net !== nearNetwork()) setNearNetwork(net);
  paintNet();
  void loadSafe();
  return () => {
    alive = false;
    clearTimeout(timer);
    boardStop?.();
    offAccount();
  };
}
export { parseEther, formatEther };
