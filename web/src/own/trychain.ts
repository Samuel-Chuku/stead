// Protect a position on Base Sepolia or Arbitrum Sepolia: the NEAR-only path. The visitor connects a
// NEAR testnet wallet, signs one message to get test ETH at their home address on the chain (no EVM
// wallet, no test-token faucet: collateral is ETH supplied through Aave's gateway), then opens,
// funds and borrows on the Borrow page, where the rescue plays on its board and is bought back.
import { chainChip } from "../chainchip";
import { icon } from "../icons";
import { connectNear, nearAccount, nearSignMessage, onNearAccount, setNearNetwork } from "../wallet/near";
import { homeOf } from "../borrow/net";
import { TESTETH_RECIPIENT, testEthMessage } from "../../../stewards/src/testethmsg";

export type TryChain = "base-sepolia" | "arbitrum-sepolia";
export const TRY_CHAINS: Record<TryChain, { name: string; market: number; explorer: string; label: string }> = {
  "base-sepolia": { name: "Base Sepolia", market: 0, explorer: "sepolia.basescan.org", label: "Basescan" },
  "arbitrum-sepolia": { name: "Arbitrum Sepolia", market: 1, explorer: "sepolia.arbiscan.io", label: "Arbiscan" },
};

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const feedUrl = () => (import.meta as any).env?.VITE_LIVE_FEED ?? (/^(localhost|127\.0\.0\.1)$/.test(location.hostname) ? "http://127.0.0.1:8788" : "https://live.usestead.xyz");
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

export function mountTryChain(root: HTMLElement, chain: TryChain): () => void {
  const C = TRY_CHAINS[chain];
  setNearNetwork("testnet");
  let account: string | null = null;
  let home: string | null = null;
  let busy = "";
  let error = "";
  let sent: { hash: string; to: string } | null = null;
  let gone = false;

  const paint = () => {
    if (gone) return;
    const borrowHref = `?net=testnet&market=${C.market}#/borrow`;
    root.innerHTML = `<section class="st-panel st-page st-trychain">
      <div class="st-label">PROTECT AN AAVE POSITION · ${esc(C.name.toUpperCase())} · WETH/USDC</div>
      <h1 class="st-page-title">Protect a position on ${esc(C.name)}, with only a NEAR wallet</h1>
      <p class="st-list-sub">Your NEAR account has a home address on ${esc(C.name)}, derived by NEAR's MPC network; only your account can move what it holds. Stead sends test ETH there, you open an Aave position from it, push it under the 1.15 trigger and watch the stewards rescue it. Everything runs on NEAR testnet and ${esc(C.name)}.</p>
      <ol class="st-try-steps">
        <li class="${account ? "is-done" : "is-now"}">
          <div class="st-try-step-head"><span class="st-label">1 · CONNECT</span>${account ? `<span class="st-try-ok">${icon("check", 12)} ${esc(account)}</span>` : ""}</div>
          <p>Connect a NEAR testnet wallet. It signs every step; there is no other wallet.</p>
          ${account ? "" : `<button type="button" class="st-push st-cut" data-connect><span class="st-lamp" aria-hidden="true"></span>CONNECT NEAR</button>`}
        </li>
        <li class="${!account ? "" : sent ? "is-done" : "is-now"}">
          <div class="st-try-step-head"><span class="st-label">2 · GET TEST ETH</span>${sent ? `<span class="st-try-ok">${icon("check", 12)} sent</span>` : ""}</div>
          <p>0.025 test ETH to your home address on ${esc(C.name)}${home ? ` <span class="st-mono">${esc(short(home))}</span>` : ""}: enough for an $80 position and its gas. Your wallet signs a message to prove the account is yours; nothing is sent from it. Once a day per account.</p>
          ${sent ? `<p><a class="st-textlink st-extlink" href="https://${C.explorer}/tx/${sent.hash}" target="_blank" rel="noopener">The transfer on ${C.label}${icon("external", 12)}</a></p>` : account ? `<button type="button" class="st-push st-cut" data-testeth${busy ? ' aria-disabled="true"' : ""}><span class="st-lamp" aria-hidden="true"></span>${busy ? esc(busy) : "SIGN AND GET TEST ETH"}</button>` : ""}
          ${error ? `<p class="st-demo-reason st-demo-refusal" role="alert">${esc(error)}</p>` : ""}
        </li>
        <li class="${sent ? "is-now" : ""}">
          <div class="st-try-step-head"><span class="st-label">3 · OPEN, BORROW, WATCH THE RESCUE</span></div>
          <p>On the Borrow page: open a position, supply the ETH (Aave's gateway takes it as WETH collateral), then borrow USDC until health reaches 1.14. Under 1.15 a rescue opens: stewards bid, the lowest premium tops up your collateral, and its board plays on the same page. Buy the claims back from your home with the USDC you borrowed.</p>
          <a class="st-push st-cut" href="${borrowHref}"><span class="st-lamp" aria-hidden="true"></span>OPEN THE BORROW PAGE ON ${esc(C.name.toUpperCase())}</a>
        </li>
      </ol>
      <p class="st-list-note">Prefer to watch first? <a class="st-textlink" href="?demo=${chain}#/live">Run a demo rescue on ${esc(C.name)}</a>: a demo borrower does all of this, and you follow every transaction.</p>
    </section>`;
    root.querySelector("[data-connect]")?.addEventListener("click", () => void connectNear().catch(() => {}));
    root.querySelector<HTMLElement>("[data-testeth]")?.addEventListener("click", () => void getTestEth());
  };

  async function getTestEth() {
    if (busy || !account) return;
    error = "";
    busy = "SIGN IN YOUR WALLET…";
    paint();
    try {
      const atMs = Date.now();
      const nonce = crypto.getRandomValues(new Uint8Array(32));
      const s = await nearSignMessage(testEthMessage(chain, account, atMs), TESTETH_RECIPIENT, nonce);
      if (s.accountId && s.accountId !== account) throw new Error(`the wallet signed as ${s.accountId}, not ${account}`);
      busy = "SENDING…";
      paint();
      const nonceB64 = btoa(String.fromCharCode(...nonce));
      const r = await fetch(`${feedUrl()}/demo/${chain}/testeth`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ account, publicKey: s.publicKey, signature: s.signature, nonce: nonceB64, atMs }), signal: AbortSignal.timeout(90_000) });
      const j = await r.json().catch(() => ({}));
      if (r.ok && j.sent) sent = { hash: j.sent.hash, to: j.sent.to };
      else if (j.already?.hash) {
        sent = { hash: j.already.hash, to: j.already.to };
        error = "Already sent to this account today: here is that transfer.";
      } else error = j.error ?? `the request failed (HTTP ${r.status})`;
    } catch (e) {
      const m = (e as Error).message;
      error = /reject|cancel|denied|closed/i.test(m) ? "Signing was cancelled: nothing was sent." : m;
    }
    busy = "";
    paint();
  }

  const onAcct = async (a: string | null) => {
    account = a;
    home = null;
    paint();
    if (a) {
      home = await homeOf("testnet", a).catch(() => null);
      paint();
    }
  };
  const off = onNearAccount((a) => void onAcct(a));
  void nearAccount().then((a) => onAcct(a));
  paint();
  return () => {
    gone = true;
    off();
  };
}
