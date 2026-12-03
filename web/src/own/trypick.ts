// Protect a position: which network and which chain. Each chain is a tile in its own colour (filled on
// mainnet, outlined on a testnet, as chain chips are everywhere), naming its market. Testnet: Sepolia is
// the guided demo, Base and Arbitrum Sepolia the NEAR-only steps. Mainnet: Ethereum is the position
// dashboard; Base and Arbitrum positions are opened and run from the Borrow page.
import { chainOf } from "../chainchip";
import { icon, type IconName } from "../icons";

export type TryNet = "testnet" | "mainnet";
type Opt = { key: string; pair: string; href: string };

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const FAM: Record<string, string> = { sepolia: "ethereum", ethereum: "ethereum", "base-sepolia": "base", base: "base", "arbitrum-sepolia": "arbitrum", arbitrum: "arbitrum" };

export const TRY_OPTS: Record<TryNet, Opt[]> = {
  testnet: [
    { key: "sepolia", pair: "LINK / DAI", href: "?#/try" },
    { key: "base-sepolia", pair: "WETH / USDC", href: "?chain=base-sepolia#/try" },
    { key: "arbitrum-sepolia", pair: "WETH / USDC", href: "?chain=arbitrum-sepolia#/try" },
  ],
  mainnet: [
    { key: "ethereum", pair: "WETH / USDC", href: "?net=mainnet#/try" },
    { key: "base", pair: "WETH / USDC", href: "?net=mainnet&chain=base#/try" },
    { key: "arbitrum", pair: "WETH / USDC", href: "?net=mainnet&chain=arbitrum#/try" },
  ],
};

/** The chain the address asks for on a network (the first chain when none, or an unknown one). */
export function tryChainOf(net: TryNet, asked: string | null): string {
  return TRY_OPTS[net].find((o) => o.key === asked)?.key ?? TRY_OPTS[net][0].key;
}

/** The network switch and the network's chains, the picked one filled. */
export function tryPickHtml(net: TryNet, chain: string): string {
  const tile = (o: Opt) => {
    const c = chainOf(o.key);
    const on = o.key === chain;
    return `<a class="st-trytile st-trytile--${FAM[o.key] ?? "other"}${net === "testnet" ? " is-test" : ""}" href="${o.href}" aria-pressed="${on}"${on ? ' aria-current="page"' : ""}>
      <span class="st-trytile-icon">${icon((c?.icon ?? "ethereum") as IconName, 20)}</span>
      <span class="st-trytile-words"><span class="st-trytile-name">${esc(c?.name ?? o.key)}</span><span class="st-trytile-pair">${esc(o.pair)}</span></span>
      ${on ? `<span class="st-trytile-on">${icon("check", 14)}</span>` : ""}</a>`;
  };
  return `<div class="st-trypick" role="group" aria-label="Network and chain to protect a position on">
    <div class="st-trypick-nets"><a href="?#/try" aria-pressed="${net === "testnet"}">TESTNET</a><a href="?net=mainnet#/try" aria-pressed="${net === "mainnet"}">MAINNET · REAL FUNDS</a></div>
    <div class="st-trypick-chains">${TRY_OPTS[net].map(tile).join("")}</div>
  </div>`;
}

const MAINNET_MARKET: Record<string, number> = { base: 1, arbitrum: 2 };

/** Mainnet Base or Arbitrum: positions there are opened and run from the Borrow page, NEAR wallet only. */
export function mainnetElsewhereHtml(chain: string): string {
  const c = chainOf(chain);
  const name = c?.name ?? chain;
  return `<section class="st-panel st-page st-trychain">
    <div class="st-label">PROTECT AN AAVE POSITION · ${esc(name.toUpperCase())} MAINNET · WETH/USDC</div>
    <h1 class="st-page-title">Protect a position on ${esc(name)}, with only a NEAR wallet</h1>
    <p class="st-list-sub">Your NEAR account has a home address on ${esc(name)}, derived by NEAR's MPC network; only your account can move what it holds. Fund it with WETH and a little ETH for gas, then open the position from the Borrow page: supply, borrow, and the stewards watch it from then on. When its health falls below 1.15 they compete to top it up, and you buy the rescue back. Real funds, on the capped contract.</p>
    <ol class="st-try-steps">
      <li class="is-now"><div class="st-try-step-head"><span class="st-label">1 · OPEN IT FROM BORROW</span></div>
        <p>The Borrow page connects your NEAR mainnet wallet, shows your ${esc(name)} home address and opens the position on market ${MAINNET_MARKET[chain] ?? "?"}. Every step is a NEAR call you approve.</p>
        <a class="st-push st-cut" href="?net=mainnet&market=${MAINNET_MARKET[chain] ?? 0}#/borrow"><span class="st-lamp" aria-hidden="true"></span>OPEN ON ${esc(name.toUpperCase())}</a></li>
    </ol>
  </section>`;
}
