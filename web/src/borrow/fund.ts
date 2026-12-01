// The Fund popup: get ETH to a position's address, either by sending it yourself or from another chain
// (NEAR included) through NEAR Intents. Every funding is recorded in this browser before anything is
// sent, can't be dismissed by a stray click while money moves, resumes after a reload, and is called
// "arrived" only when the position's balance on its own chain has grown by the quoted amount.
import qrcode from "qrcode-generator";
import { formatUnits, parseEther, parseUnits, type Address, type Hex } from "viem";
import { chainByKey, FUNDING_SOURCES, TOKENS, type ChainKey } from "../../../stewards/src/chains";
import { icon, type IconName } from "../icons";
import { tokenMark } from "../own/tokenmarks";
import { nearCallMany, nearTransfer, outcomeHash } from "../wallet/near";
import { advance, canSend, DESTINATION_ASSET, FINAL_STEPS, FUNDING_KEY, fundingNeed, inFlight, loadFundings, quoteRequest, SOURCE_ASSETS, type FundingRecord, type Net, type SourceAsset } from "./logic";
import { evm, ftBalance, nativeBalance, nearBalance, oneClickQuote, oneClickStatus, oneClickSubmit, tokenBalance, type OneClickQuote } from "./net";
import { dialogBehaviour, esc, homeStep, runSteps, short, type Market, type MarketExt, type Position, type Step } from "./page";
import { homeTransferGas } from "../../../stewards/src/gaslimits";
import { chainByKey as chainOfKey } from "../../../stewards/src/chains";
const homeGas = (kind: "native" | "erc20", chain: string) => homeTransferGas(kind, chainOfKey(chain)?.id);

const store = {
  all(): FundingRecord[] {
    try {
      return loadFundings(localStorage.getItem(FUNDING_KEY));
    } catch {
      return [];
    }
  },
  put(r: FundingRecord) {
    const all = store.all().filter((x) => x.id !== r.id);
    all.push(r);
    try {
      localStorage.setItem(FUNDING_KEY, JSON.stringify(all.slice(-50)));
    } catch {
      /* private mode: the deposit address is shown on screen; write it down */
    }
  },
};

const fmt = (v: bigint, d: number, p = 6) => {
  const [w, f = ""] = formatUnits(v, d).split(".");
  return f ? `${w}.${f.slice(0, p).replace(/0+$/, "") || "0"}` : w;
};
function qr(text: string): string {
  const q = qrcode(0, "M");
  q.addData(text);
  q.make();
  return q.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
}
const copyBtn = (text: string) => `<button class="st-bw-copy" data-copy="${esc(text)}" aria-label="Copy">${icon("check", 12)}<span>COPY</span></button>`;

/** `home`: the user's home address, offered as a source ("from your home address"). `toHome`: this
 *  funding's destination is the home address itself (the Home wallet's Deposit), not a position. */
type Opts = { net: Net; account: string; position: Position; market: Market & { ext: MarketExt | null }; chain: ChainKey; onDone: () => void; home?: Address; toHome?: boolean };

/** Deposit to the home address from another chain (NEAR Intents) or by transfer: the Fund flow, aimed at the home address. */
export function openHomeDeposit(o: { net: Net; account: string; home: Address; chain: ChainKey; onDone: () => void }) {
  const weth = (TOKENS.find((t) => t.chain === o.chain && t.symbol === "WETH")?.address ?? "0x4200000000000000000000000000000000000006") as Address;
  const pseudo = { id: -1, owner: o.account, market_id: -1, evm_address: o.home, payout: o.home, next_nonce: 0, open_rescues: [], active_auction: null, pending: null } as Position;
  const m = { id: -1, chain_id: chainByKey(o.chain)!.id!, pool: weth, collateral: weth, debt: weth, collateral_decimals: 18, debt_decimals: 18, lt_bps: 0, gas_limit_cap: "0", max_fee_cap: "0", ext: { gateway: weth, a_collateral: null, l1_fee_cap: "0" } } as Market & { ext: MarketExt };
  openFund({ net: o.net, account: o.account, position: pseudo, market: m, chain: o.chain, onDone: o.onDone, toHome: true });
}

export function openFund(o: Opts) {
  const { net, account, position, market, chain } = o;
  const gateway = !!market.ext?.gateway;
  const dest = DESTINATION_ASSET[chain];
  const destToken = gateway ? null : (market.collateral as Address); // WETH where there's no gateway
  const d = document.createElement("dialog");
  d.className = "st-bw-dialog st-bw-fund";
  document.body.append(d);
  d.showModal();
  let busy = false; // money may be in flight: the dialog only minimises
  let poll: ReturnType<typeof setTimeout> | undefined;
  d.addEventListener("cancel", (e) => {
    e.preventDefault();
    minimise();
  });
  dialogBehaviour(d, () => minimise());
  function minimise() {
    if (!d.isConnected) return;
    clearTimeout(poll);
    d.close();
    d.remove();
    o.onDone();
  }
  const balanceAtDest = () => (destToken ? tokenBalance(chain, destToken, position.evm_address) : nativeBalance(chain, position.evm_address));

  // a funding already in flight for this position: reopen it
  const open = inFlight(store.all(), net, position.id);
  if (open) return track(open);
  pick();

  function shell(body: string) {
    d.innerHTML = `<div class="st-bw-fundhead"><div class="st-label">${o.toHome ? "DEPOSIT TO YOUR HOME ADDRESS" : `FUND POSITION #${position.id}`} · ${esc((chainByKey(chain)?.name ?? chain).toUpperCase())}</div><button class="st-icon-btn" data-min aria-label="Minimise">${icon("close", 16)}</button></div>${body}`;
    d.querySelector<HTMLButtonElement>("[data-min]")!.onclick = () => (busy ? minimise() : minimise());
    for (const b of d.querySelectorAll<HTMLButtonElement>("[data-copy]")) b.onclick = () => void navigator.clipboard?.writeText(b.dataset.copy!).then(() => (b.querySelector("span")!.textContent = "COPIED"));
  }

  // ── step 1: how much, and from where (two choices; NEAR Intents opens its chains, then their tokens) ──
  function pick() {
    const intentsOn = net === "mainnet" && !!dest;
    const sources = FUNDING_SOURCES.map((k) => chainByKey(k)!).filter(Boolean);
    const sym = gateway ? "ETH" : "WETH";
    shell(`<label class="st-bw-field"><span class="st-label">${o.toHome ? "AMOUNT" : "COLLATERAL TO ADD"}</span><span class="st-bw-amt"><input type="number" min="0" step="0.001" value="${o.toHome ? "0.01" : "0.06"}" data-amt><b>${sym}</b></span></label>
      <p class="st-bw-quiet" data-need></p>
      <div class="st-bw-choices${o.home && !o.toHome ? " st-bw-choices--3" : ""}">
        ${o.home && !o.toHome ? `<button class="st-bw-choice" data-src="home"><span class="st-bw-choice-t">From your home address</span><span class="st-bw-choice-s" data-homebal>Reading its balance…</span></button>` : ""}
        <button class="st-bw-choice" data-src="transfer"><span class="st-bw-choice-t">Send ${sym} yourself</span><span class="st-bw-choice-s">From any wallet or exchange, on ${esc(chainByKey(chain)?.name ?? chain)}</span></button>
        <button class="st-bw-choice" data-intents aria-expanded="false" ${intentsOn ? "" : "disabled"}><span class="st-bw-choice-t">NEAR Intents</span><span class="st-bw-choice-s">${intentsOn ? "From NEAR or another chain, swapped and delivered" : "Mainnet only"}</span></button>
      </div>
      <div class="st-bw-intents" hidden>
        <div class="st-label">PAY FROM</div>
        <div class="st-bw-chaingrid">${sources.map((c) => `<button class="st-bw-chainbtn" data-chain="${c.key}">${icon(c.icon as IconName, 18)}<span>${esc(c.name)}</span></button>`).join("")}</div>
        <div class="st-bw-assetrow" data-assets></div>
      </div>`);
    const amt = d.querySelector<HTMLInputElement>("[data-amt]")!;
    const need = () => {
      try {
        const v = parseEther(amt.value || "0");
        // a deposit to the home address needs no gas reserve: exactly the amount arrives
        const n = o.toHome ? (v > 0n ? { collateral: v, gas: 0n, total: v } : fundingNeed(0n, chain)) : fundingNeed(v, chain);
        d.querySelector<HTMLElement>("[data-need]")!.textContent = o.toHome ? `${fmt(n.total, 18)} ETH arrives at your home address.` : `${fmt(n.total, 18)} ${sym} arrives: ${fmt(n.collateral, 18)} to supply, ${fmt(n.gas, 18)} kept for the position's gas.`;
        return n;
      } catch (e) {
        d.querySelector<HTMLElement>("[data-need]")!.textContent = (e as Error).message;
        return null;
      }
    };
    amt.oninput = () => void need();
    need();
    const hb = d.querySelector<HTMLButtonElement>('[data-src="home"]');
    if (hb && o.home) {
      const hm = o.home;
      void nativeBalance(chain, hm).then(async (eth) => {
        const w = gateway ? 0n : await tokenBalance(chain, market.collateral as Address, hm).catch(() => 0n);
        const el = d.querySelector<HTMLElement>("[data-homebal]");
        if (el) el.textContent = `${fmt(eth, 18, 5)} ETH${gateway ? "" : ` · ${fmt(w, 18, 5)} WETH`} on ${chainByKey(chain)!.name}`;
      });
      hb.onclick = async () => {
        const n = need();
        if (!n) return;
        const eth = await nativeBalance(chain, hm);
        const w = gateway ? 0n : await tokenBalance(chain, market.collateral as Address, hm);
        const steps: Step[] = [];
        if (gateway) {
          if (eth < n.total) return void (d.querySelector<HTMLElement>("[data-need]")!.textContent = `Your home address has ${fmt(eth, 18)} ETH: not enough for ${fmt(n.total, 18)} plus its gas. Deposit to it first.`);
          steps.push(homeStep(net, account, hm, chain, () => ({ kind: "native", to: position.evm_address, value: n.total }), homeGas("native", chain), `Send ${fmt(n.total, 18)} ETH to position #${position.id}`, `From your home address ${short(hm)}: ${fmt(n.collateral, 18)} to supply and ${fmt(n.gas, 18)} for the position's gas.`, position.id));
        } else {
          // markets without Aave's gateway take WETH: wrap what's missing, send it, and the gas ETH
          const wantW = n.collateral;
          if (w < wantW) steps.push(homeStep(net, account, hm, chain, () => ({ kind: "wrap", weth: market.collateral as Address, value: wantW - w }), 60_000n, `Wrap ${fmt(wantW - w, 18)} ETH`, "Your home address turns ETH into WETH.", position.id));
          steps.push(homeStep(net, account, hm, chain, () => ({ kind: "erc20", token: market.collateral as Address, to: position.evm_address, amount: wantW }), homeGas("erc20", chain), `Send ${fmt(wantW, 18)} WETH to position #${position.id}`, "From your home address.", position.id));
          steps.push(homeStep(net, account, hm, chain, () => ({ kind: "native", to: position.evm_address, value: n.gas }), homeGas("native", chain), `Send ${fmt(n.gas, 18)} ETH for the position's gas`, "From your home address.", position.id));
        }
        minimise();
        runSteps("Fund from your home address", steps, o.onDone);
      };
    }
    d.querySelector<HTMLButtonElement>('[data-src="transfer"]')!.onclick = () => {
      const n = need();
      if (n) void transfer(n.total);
    };
    const ib = d.querySelector<HTMLButtonElement>("[data-intents]")!;
    const panel = d.querySelector<HTMLElement>(".st-bw-intents")!;
    ib.onclick = () => {
      panel.hidden = !panel.hidden;
      ib.setAttribute("aria-expanded", String(!panel.hidden));
    };
    for (const b of d.querySelectorAll<HTMLButtonElement>("[data-chain]"))
      b.onclick = () => {
        for (const x of d.querySelectorAll<HTMLButtonElement>("[data-chain]")) x.setAttribute("aria-pressed", String(x === b));
        const list = SOURCE_ASSETS.filter((a) => a.chain === b.dataset.chain);
        const row = d.querySelector<HTMLElement>("[data-assets]")!;
        row.innerHTML = `<div class="st-label">PAY WITH</div><div class="st-bw-chips">${list.map((a, i) => `<button class="st-bw-chainbtn" data-asset="${i}">${tokenMark(a.symbol, 16) || ""}<span>${esc(a.symbol)}</span></button>`).join("")}</div>`;
        for (const x of row.querySelectorAll<HTMLButtonElement>("[data-asset]"))
          x.onclick = () => {
            const n = need();
            if (n) void quote(list[Number(x.dataset.asset)], n.total);
          };
      };
  }

  // ── a plain transfer ──
  async function transfer(total: bigint) {
    const rec: FundingRecord = { id: `transfer:${net}:${position.id}:${Date.now()}`, net, positionId: position.id, destChain: chain, destination: position.evm_address, expectOut: total.toString(), balanceBefore: (await balanceAtDest()).toString(), source: null, depositAddress: null, amountIn: total.toString(), deadline: null, sentTx: null, step: "deposit", createdAt: Date.now() };
    store.put(rec);
    track(rec);
  }

  // ── step 2: the quote for the chosen asset ──
  async function quote(source: SourceAsset, total: bigint) {
    shell(`<p class="st-bw-quiet">Asking NEAR Intents for a quote…</p>`);
    const refundTo = source.chain === "near" ? account : null;
    let q: OneClickQuote;
    let evmFrom: Address | null = null;
    try {
      if (!refundTo) evmFrom = await evmWalletAddress(); // refunds go back to the wallet that pays
      q = await oneClickQuote(quoteRequest({ source, destinationAssetId: gateway ? dest!.gateway : dest!.weth, amountOut: total, recipient: position.evm_address, refundTo: refundTo ?? evmFrom!, now: Date.now(), dry: false }));
    } catch (e) {
      shell(`<p class="st-bw-err">${esc((e as Error).message)}</p><p class="st-bw-quiet">Nothing was sent. You can send ETH yourself instead.</p><button class="st-bw-btn st-cut" data-back>BACK</button>`);
      d.querySelector<HTMLButtonElement>("[data-back]")!.onclick = () => pick();
      return;
    }
    const inUsd = Number(q.amountInUsd ?? 0), outUsd = Number(q.amountOutUsd ?? 0);
    const rec: FundingRecord = { id: q.depositAddress!, net, positionId: position.id, destChain: chain, destination: position.evm_address, expectOut: total.toString(), balanceBefore: (await balanceAtDest()).toString(), source, depositAddress: q.depositAddress!, amountIn: q.amountIn, deadline: q.deadline ?? null, sentTx: null, step: "deposit", createdAt: Date.now() };
    shell(`<dl class="st-bw-kv">
        <div><dt>YOU SEND</dt><dd>${fmt(BigInt(q.amountIn), source.decimals)} ${esc(source.symbol)} on ${esc(chainByKey(source.chain)!.name)}</dd></div>
        <div><dt>ARRIVES</dt><dd>${fmt(total, 18)} ${gateway ? "ETH" : "WETH"} at #${position.id}</dd></div>
        <div><dt>COST</dt><dd>${inUsd && outUsd ? `$${(inUsd - outUsd).toFixed(2)} (${(((inUsd - outUsd) / outUsd) * 100).toFixed(2)}%)` : "shown by NEAR Intents"}</dd></div>
        <div><dt>TIME</dt><dd>about ${q.timeEstimate ?? "?"} s</dd></div>
      </dl>
      <p class="st-bw-quiet">Quote valid until ${q.deadline ? new Date(q.deadline).toLocaleTimeString() : "its deadline"}. Refunds go to ${esc(refundTo ?? short(evmFrom!))}. The deposit address is used once.</p>
      <div class="st-bw-row"><button class="st-bw-btn st-cut" data-go>FUND</button><button class="st-bw-btn st-bw-btn--ghost st-cut" data-back>BACK</button></div>`);
    d.querySelector<HTMLButtonElement>("[data-back]")!.onclick = () => pick();
    d.querySelector<HTMLButtonElement>("[data-go]")!.onclick = () => {
      store.put(rec); // recorded before anything is sent
      void pay(rec);
    };
  }

  // ── step 3: the deposit (NEAR wallet, or an EVM wallet, or by hand) ──
  async function pay(rec: FundingRecord) {
    const can = canSend(rec, Date.now());
    if (!can.ok) return track(rec);
    const s = rec.source!;
    busy = true;
    shell(`<p class="st-bw-quiet">Confirm in your ${s.chain === "near" ? "NEAR" : ""} wallet: send exactly ${fmt(BigInt(rec.amountIn!), s.decimals)} ${esc(s.symbol)} to the deposit address.</p>${manualBox(rec)}`);
    try {
      let hash: string | null;
      if (s.chain === "near") hash = await payFromNear(rec);
      else hash = await payFromEvm(rec);
      rec = { ...rec, sentTx: hash ?? "sent" };
      store.put(rec);
      if (hash) await oneClickSubmit(rec.depositAddress!, hash, s.chain === "near" ? account : undefined);
    } catch (e) {
      busy = false;
      store.put(rec);
      shell(`<p class="st-bw-err">Not sent: ${esc((e as Error).message.slice(0, 200))}</p><p class="st-bw-quiet">Nothing left your wallet. You can try again with the same quote until it expires, or send by hand below.</p>${manualBox(rec)}<div class="st-bw-row"><button class="st-bw-btn st-cut" data-retry>TRY AGAIN</button><button class="st-bw-btn st-bw-btn--ghost st-cut" data-sent>I SENT IT BY HAND</button></div>`);
      d.querySelector<HTMLButtonElement>("[data-retry]")!.onclick = () => void pay(rec);
      d.querySelector<HTMLButtonElement>("[data-sent]")!.onclick = () => {
        rec = { ...rec, sentTx: "by hand" };
        store.put(rec);
        track(rec);
      };
      return;
    }
    track(rec);
  }

  function manualBox(rec: FundingRecord) {
    const s = rec.source;
    const addr = rec.depositAddress ?? position.evm_address;
    const amount = s ? `${fmt(BigInt(rec.amountIn!), s.decimals)} ${s.symbol} on ${chainByKey(s.chain)!.name}` : `${fmt(BigInt(rec.expectOut), 18)} ${gateway ? "ETH" : "WETH"} on ${chainByKey(chain)!.name}`;
    return `<div class="st-bw-manual"><div class="st-bw-qr">${qr(addr)}</div><div>
      <div class="st-label">SEND EXACTLY</div><p class="st-bw-big">${esc(amount)}</p>
      <div class="st-label">TO</div><p class="st-mono st-bw-addr">${esc(addr)}</p>${copyBtn(addr)}
      ${s ? "" : `<p class="st-bw-quiet">Only on ${esc(chainByKey(chain)!.name)}. Check the whole address before you send: lookalike addresses exist.</p>`}</div></div>`;
  }

  async function payFromNear(rec: FundingRecord): Promise<string | null> {
    const s = rec.source!;
    const amount = BigInt(rec.amountIn!);
    const to = rec.depositAddress!;
    const storage: [string, object, bigint, bigint] = ["storage_deposit", { account_id: to, registration_only: true }, 30n, 1_250_000_000_000_000_000_000n];
    if (s.symbol === "NEAR") {
      const have = await nearBalance(net, account);
      if (have < amount + 50_000_000_000_000_000_000_000n) throw new Error(`your NEAR balance is ${fmt(have, 24, 3)}: not enough for ${fmt(amount, 24, 3)} plus fees`);
      // wrap the NEAR, register the deposit account, then transfer: one confirmation
      return outcomeHash(await nearCallMany("wrap.near", [["near_deposit", {}, 10n, amount], storage, ["ft_transfer", { receiver_id: to, amount: amount.toString() }, 30n, 1n]]));
    }
    const have = await ftBalance(net, s.token!, account);
    if (have < amount) throw new Error(`your ${s.symbol} balance is ${fmt(have, s.decimals)}: not enough for ${fmt(amount, s.decimals)}`);
    return outcomeHash(await nearCallMany(s.token!, [storage, ["ft_transfer", { receiver_id: to, amount: amount.toString() }, 30n, 1n]]));
  }

  async function payFromEvm(rec: FundingRecord): Promise<string> {
    const s = rec.source!;
    const c = chainByKey(s.chain)!;
    const eth = (window as unknown as { ethereum?: { request: (a: { method: string; params?: unknown[] }) => Promise<any> } }).ethereum;
    if (!eth) throw new Error("no browser wallet found: send by hand instead");
    const [from] = (await eth.request({ method: "eth_requestAccounts" })) as string[];
    const hexId = `0x${c.id!.toString(16)}`;
    if ((await eth.request({ method: "eth_chainId" })) !== hexId) {
      try {
        await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: hexId }] });
      } catch {
        await eth.request({ method: "wallet_addEthereumChain", params: [{ chainId: hexId, chainName: c.name, nativeCurrency: { name: c.native, symbol: c.native, decimals: 18 }, rpcUrls: c.rpcs, blockExplorerUrls: c.explorer ? [`https://${c.explorer.host}`] : [] }] });
      }
    }
    if ((await eth.request({ method: "eth_chainId" })) !== hexId) throw new Error(`the wallet is not on ${c.name}`);
    const amount = BigInt(rec.amountIn!);
    const to = rec.depositAddress as Address;
    const tx = s.token
      ? { from, to: s.token, data: `0xa9059cbb${to.slice(2).toLowerCase().padStart(64, "0")}${amount.toString(16).padStart(64, "0")}` }
      : { from, to, value: `0x${amount.toString(16)}` };
    const hash = (await eth.request({ method: "eth_sendTransaction", params: [tx] })) as Hex;
    await evm(s.chain).waitForTransactionReceipt({ hash, timeout: 300_000 }).catch(() => undefined);
    return hash;
  }

  // ── step 4: tracking until it lands (or is refunded) ──
  function track(rec: FundingRecord, partial = 0n) {
    busy = !FINAL_STEPS.includes(rec.step);
    const cancellable = !FINAL_STEPS.includes(rec.step) && (!rec.source || !rec.sentTx);
    const steps = rec.source
      ? [["deposit", "Waiting for your deposit"], ["waiting", "NEAR Intents saw the deposit"], ["processing", "Swapping and sending"], ["delivered", "Sent to the position"], ["arrived", "Arrived: balance read on " + chainByKey(chain)!.name]]
      : [["deposit", "Waiting for your transfer"], ["arrived", "Arrived: balance read on " + chainByKey(chain)!.name]];
    const at = steps.findIndex(([k]) => k === rec.step);
    const final = { refunded: "Refunded by NEAR Intents to " + (rec.source?.chain === "near" ? account : "the wallet that paid") + ". Nothing reached the position.", failed: "NEAR Intents could not complete it. Any deposit is refunded to where it came from.", expired: "The quote expired before a deposit was made. Nothing was sent; ask for a new one.", incomplete: "The deposit was less than the quote asked: NEAR Intents refunds it." }[rec.step as "refunded"];
    shell(`<ol class="st-bw-steps">${steps.map(([k, label], i) => `<li data-state="${i < at || rec.step === "arrived" ? "done" : i === at ? "run" : ""}"><span class="st-bw-stepdot"></span><div><strong>${esc(label)}</strong></div></li>`).join("")}</ol>
      ${final ? `<p class="st-bw-err">${esc(final)}</p>` : ""}
      ${rec.step === "deposit" ? manualBox(rec) : ""}
      ${rec.depositAddress ? `<p class="st-bw-quiet">Deposit address <span class="st-mono">${esc(short(rec.depositAddress))}</span> ${copyBtn(rec.depositAddress)} · recorded in this browser; status from NEAR Intents, arrival read on chain.</p>` : ""}
      ${partial > 0n && rec.step !== "arrived" ? `<p class="st-bw-quiet">${fmt(partial, 18)} of ${fmt(BigInt(rec.expectOut), 18)} has arrived so far.</p>` : ""}
      <div class="st-bw-row">${rec.step === "arrived" || final ? `<button class="st-bw-btn st-cut" data-done>DONE</button>` : `<button class="st-bw-btn st-bw-btn--ghost st-cut" data-min2>MINIMISE</button>`}${rec.step === "deposit" && !rec.source ? `<button class="st-bw-btn st-cut" data-check>CHECK NOW</button>` : ""}${cancellable ? `<button class="st-bw-btn st-bw-btn--ghost st-cut" data-change>CHANGE HOW I FUND</button>` : ""}</div>`);
    d.querySelector<HTMLButtonElement>("[data-change]")?.addEventListener("click", () => {
      // nothing was sent from this page: dropping the record is safe (a transfer sent later still lands)
      clearTimeout(poll);
      store.put({ ...rec, step: "expired" });
      pick();
    });
    d.querySelector<HTMLButtonElement>("[data-done]")?.addEventListener("click", () => {
      busy = false;
      minimise();
    });
    d.querySelector<HTMLButtonElement>("[data-min2]")?.addEventListener("click", () => minimise());
    d.querySelector<HTMLButtonElement>("[data-check]")?.addEventListener("click", () => void tick(rec));
    if (!FINAL_STEPS.includes(rec.step) && rec.step !== "incomplete") poll = setTimeout(() => void tick(rec), 5000);
  }
  async function tick(rec: FundingRecord) {
    clearTimeout(poll);
    try {
      const st = rec.depositAddress ? await oneClickStatus(rec.depositAddress) : null;
      const bal = await balanceAtDest();
      const next = advance(rec, { status: st?.status, balanceNow: bal, now: Date.now() });
      store.put(next);
      const grew = bal - BigInt(rec.balanceBefore);
      if (d.isConnected) track(next, grew > 0n ? grew : 0n);
    } catch {
      if (d.isConnected) poll = setTimeout(() => void tick(rec), 10_000);
    }
  }
}

/** The connected EVM wallet's address (asks to connect), used as the refund address for EVM sources. */
async function evmWalletAddress(): Promise<Address> {
  const eth = (window as unknown as { ethereum?: { request: (a: { method: string }) => Promise<string[]> } }).ethereum;
  if (!eth) throw new Error("no browser wallet found: connect one to pay from an EVM chain, or send ETH yourself");
  const [a] = await eth.request({ method: "eth_requestAccounts" });
  if (!a) throw new Error("the wallet shared no address");
  return a as Address;
}
export { parseUnits };
