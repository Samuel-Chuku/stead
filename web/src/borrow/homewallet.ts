// The Home wallet: the user's home address (the same on every EVM chain, signed for only by their NEAR
// account through MPC). Balances per chain, Deposit (the address and a QR code), and Withdraw to any
// address: the destination is checked (EIP-55 checksum, never the zero address), shown in full with its
// ends highlighted, and confirmed with a tick; the page shows the transaction before the wallet is asked
// to sign its hash, and refuses to send a signature that doesn't belong to the home address.
import qrcode from "qrcode-generator";
import { formatUnits, parseUnits, type Address } from "viem";
import { chainByKey, TOKENS, type ChainKey } from "../../../stewards/src/chains";
import { icon, type IconName } from "../icons";
import { checkAddress, sendAllNative, type Net } from "./logic";
import { homeFees, nativeBalance, tokenBalance } from "./net";
import { dialogBehaviour, esc, homeStep, runSteps, short } from "./page";
import { openHomeDeposit } from "./fund";
import { homeTransferGas } from "../../../stewards/src/gaslimits";
const homeGas = (kind: "native" | "erc20", chain: string) => homeTransferGas(kind, chainByKey(chain)?.id);

type Opts = { net: Net; account: string; home: Address; onDone: () => void };
const CHAINS_BY_NET: Record<Net, ChainKey[]> = { mainnet: ["base", "ethereum", "arbitrum"], testnet: ["base-sepolia", "arbitrum-sepolia"] };
/** "Base, Ethereum and Arbitrum". */
const andList = (xs: string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);
const fmt = (v: bigint, d: number, p = 6) => {
  const [w, f = ""] = formatUnits(v, d).split(".");
  return f ? `${w}.${f.slice(0, p).replace(/0+$/, "") || "0"}` : w;
};
type Bal = { chain: ChainKey; symbol: string; token: Address | null; decimals: number; value: bigint };

export function openHomeWallet(o: Opts) {
  const { net, account, home } = o;
  const d = document.createElement("dialog");
  d.className = "st-bw-dialog st-bw-home";
  document.body.append(d);
  d.showModal();
  const close = () => {
    if (!d.isConnected) return;
    d.close();
    d.remove();
    o.onDone();
  };
  dialogBehaviour(d, close);
  d.addEventListener("cancel", (e) => {
    e.preventDefault();
    close();
  });
  let tab: "balances" | "deposit" | "withdraw" = "balances";
  let bals: Bal[] = [];

  function shell(body: string) {
    d.innerHTML = `<div class="st-bw-fundhead"><div class="st-label">HOME WALLET · ${esc(account)}</div><button class="st-icon-btn" data-x aria-label="Close">${icon("close", 16)}</button></div>
      <p class="st-mono st-bw-addr">${esc(home)}</p>
      <div class="st-seg st-bw-tabs" role="tablist">${(["balances", "deposit", "withdraw"] as const).map((t) => `<button role="tab" data-tab="${t}" aria-pressed="${t === tab}">${t.toUpperCase()}</button>`).join("")}</div>
      ${body}`;
    d.querySelector<HTMLButtonElement>("[data-x]")!.onclick = close;
    for (const b of d.querySelectorAll<HTMLButtonElement>("[data-tab]"))
      b.onclick = () => {
        tab = b.dataset.tab as typeof tab;
        paint();
      };
  }

  async function readBalances() {
    const out: Bal[] = [];
    for (const chain of CHAINS_BY_NET[net]) {
      const c = chainByKey(chain)!;
      out.push({ chain, symbol: c.native, token: null, decimals: 18, value: await nativeBalance(chain, home).catch(() => 0n) });
      for (const t of TOKENS.filter((t) => t.chain === chain)) out.push({ chain, symbol: t.symbol, token: t.address as Address, decimals: t.decimals, value: await tokenBalance(chain, t.address as Address, home).catch(() => 0n) });
    }
    bals = out;
  }

  function paint() {
    if (tab === "balances") {
      shell(`<table class="st-bw-bals"><tbody>${bals
        .map((b) => `<tr><td>${icon((chainByKey(b.chain)?.icon ?? "ethereum") as IconName, 14)} ${esc(chainByKey(b.chain)!.name)}</td><td>${esc(b.symbol)}</td><td class="st-bw-num">${fmt(b.value, b.decimals)}</td></tr>`)
        .join("")}</tbody></table><p class="st-bw-quiet">Read from each chain just now.</p>`);
    } else if (tab === "deposit") {
      const q = qrcode(0, "M");
      q.addData(home);
      q.make();
      shell(`<div class="st-bw-manual"><div class="st-bw-qr">${q.createSvgTag({ cellSize: 4, margin: 2, scalable: true })}</div><div>
        <div class="st-label">YOUR HOME ADDRESS</div><p class="st-mono st-bw-addr">${esc(home)}</p>
        <button class="st-bw-copy" data-copy>${icon("check", 12)}<span>COPY</span></button>
        <p class="st-bw-quiet">The same address on ${andList(CHAINS_BY_NET[net].map((c) => esc(chainByKey(c)!.name)))} (and every EVM chain). Send only EVM tokens to it. Only your NEAR account can move them.</p></div></div>
        <div class="st-label">OR FROM NEAR OR ANOTHER CHAIN</div>
        <div class="st-bw-chips">${CHAINS_BY_NET[net].map((c) => `<button class="st-bw-chainbtn" data-intents-to="${c}" ${net === "mainnet" ? "" : "disabled"}>${icon((chainByKey(c)?.icon ?? "ethereum") as IconName, 16)}<span>ETH on ${esc(chainByKey(c)!.name)}</span></button>`).join("")}</div>
        <p class="st-bw-quiet">${net === "mainnet" ? "Through NEAR Intents: pay from NEAR or another chain, ETH arrives here." : "NEAR Intents is mainnet only."}</p>`);
      for (const b of d.querySelectorAll<HTMLButtonElement>("[data-intents-to]"))
        b.onclick = () => {
          close();
          openHomeDeposit({ net, account, home, chain: b.dataset.intentsTo as ChainKey, onDone: o.onDone });
        };
      d.querySelector<HTMLButtonElement>("[data-copy]")!.onclick = (e) => void navigator.clipboard?.writeText(home).then(() => ((e.currentTarget as HTMLElement).querySelector("span")!.textContent = "COPIED"));
    } else withdraw();
  }

  function withdraw() {
    const opts = bals.filter((b) => b.value > 0n);
    shell(opts.length
      ? `<label class="st-bw-field"><span class="st-label">WHAT</span><select data-what>${opts.map((b, i) => `<option value="${i}">${esc(b.symbol)} on ${esc(chainByKey(b.chain)!.name)} · ${fmt(b.value, b.decimals)}</option>`).join("")}</select></label>
        <label class="st-bw-field"><span class="st-label">AMOUNT</span><span class="st-bw-inrow"><input type="text" inputmode="decimal" data-amt placeholder="0.0"><button class="st-bw-copy" data-all>ALL</button></span></label>
        <label class="st-bw-field"><span class="st-label">TO ADDRESS</span><input type="text" spellcheck="false" autocomplete="off" data-to placeholder="0x…"></label>
        <div class="st-bw-tocheck" data-tocheck></div>
        <label class="st-bw-tick"><input type="checkbox" data-tick disabled> I checked the whole address, start to end</label>
        <button class="st-bw-btn st-cut" data-send disabled>WITHDRAW</button>`
      : `<p class="st-bw-quiet">Nothing to withdraw yet.</p>`);
    if (!opts.length) return;
    const what = d.querySelector<HTMLSelectElement>("[data-what]")!;
    const amt = d.querySelector<HTMLInputElement>("[data-amt]")!;
    const to = d.querySelector<HTMLInputElement>("[data-to]")!;
    const tick = d.querySelector<HTMLInputElement>("[data-tick]")!;
    const send = d.querySelector<HTMLButtonElement>("[data-send]")!;
    const check = d.querySelector<HTMLElement>("[data-tocheck]")!;
    const sel = () => opts[Number(what.value)];
    const update = () => {
      const r = checkAddress(to.value);
      if (!to.value) check.innerHTML = "";
      else if (!r.ok) check.innerHTML = `<p class="st-bw-err">${esc(r.why)}</p>`;
      else check.innerHTML = `<p class="st-mono st-bw-addrcheck"><mark>${r.address.slice(0, 8)}</mark>${r.address.slice(8, -6)}<mark>${r.address.slice(-6)}</mark></p>${r.address.toLowerCase() === home.toLowerCase() ? `<p class="st-bw-err">That is your home address itself.</p>` : ""}`;
      tick.disabled = !r.ok;
      if (!r.ok) tick.checked = false;
      let amountOk = false;
      try {
        const v = parseUnits(amt.value || "0", sel().decimals);
        amountOk = v > 0n && v <= sel().value;
      } catch {
        amountOk = false;
      }
      send.disabled = !(r.ok && tick.checked && amountOk && r.address.toLowerCase() !== home.toLowerCase());
    };
    for (const el of [what, amt, to, tick]) el.oninput = update;
    what.onchange = update;
    tick.onchange = update;
    d.querySelector<HTMLButtonElement>("[data-all]")!.onclick = async () => {
      const b = sel();
      if (b.token) amt.value = formatUnits(b.value, b.decimals);
      else {
        const f = await homeFees(b.chain, home);
        amt.value = formatUnits(sendAllNative(b.value, homeGas("native", b.chain), f.maxFeePerGas, b.chain), 18);
      }
      update();
    };
    send.onclick = () => {
      const b = sel();
      const r = checkAddress(to.value);
      if (!r.ok) return;
      const value = parseUnits(amt.value, b.decimals);
      const cname = chainByKey(b.chain)!.name;
      close();
      runSteps(
        "Withdraw from your home address",
        [
          homeStep(net, account, home, b.chain, () => (b.token ? { kind: "erc20", token: b.token, to: r.address, amount: value } : { kind: "native", to: r.address, value }), homeGas(b.token ? "erc20" : "native", b.chain), `Send ${fmt(value, b.decimals)} ${b.symbol} on ${cname}`, `To <span class="st-mono">${esc(r.address)}</span> (${esc(short(r.address))}). From your home address ${esc(short(home))}.`),
        ],
        o.onDone,
      );
    };
  }

  shell(`<p class="st-bw-quiet">Reading balances…</p>`);
  void readBalances().then(() => d.isConnected && paint());
}
