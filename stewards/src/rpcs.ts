// Which RPC nodes each network uses, built from the provider keys in .env, main node first. A setting
// named directly in .env (MAINNET_NEAR_RPC_URL, SEPOLIA_RPC_FALLBACK, …) still wins over this plan.
// Mainnet and testnet lists are built from separate keys and never share a node. Nothing here is
// ever printed: keyed URLs carry their key in the path.
//
// NEAR mainnet:  dRPC (keyed) → BlockPI → All That Node → FastNEAR public → dRPC public; transactions: BlockPI first
// NEAR testnet:  dRPC (keyed) → FastNEAR public → dRPC public; transactions: FastNEAR public first
// EVM mainnets:  Alchemy (mainnet app) → BlockPI → dRPC public → publicnode → the chain's own
// EVM testnets:  Alchemy (testnet app) → BlockPI (Base/Arbitrum Sepolia) or All That Node (Sepolia)
//                → dRPC public → publicnode → the chain's own

/** The last path segment of a keyed URL (Alchemy and BlockPI put the key there). */
const keyOf = (url: string | undefined) => (url ? url.replace(/\/+$/, "").split("/").pop() ?? "" : "");
const join = (xs: (string | undefined)[]) => [...new Set(xs.filter((x): x is string => !!x && x.length > 0))].join(",");

const ALCHEMY_HOST: Record<string, string> = {
  ethereum: "eth-mainnet", base: "base-mainnet", arbitrum: "arb-mainnet",
  sepolia: "eth-sepolia", "base-sepolia": "base-sepolia", "arbitrum-sepolia": "arb-sepolia",
};
const BLOCKPI_HOST: Record<string, string> = {
  ethereum: "ethereum", base: "base", arbitrum: "arbitrum", "base-sepolia": "base-sepolia", "arbitrum-sepolia": "arbitrum-sepolia",
};
const PUBLIC: Record<string, string[]> = {
  ethereum: ["https://eth.drpc.org", "https://ethereum-rpc.publicnode.com"],
  base: ["https://base.drpc.org", "https://base-rpc.publicnode.com", "https://mainnet.base.org"],
  arbitrum: ["https://arbitrum.drpc.org", "https://arbitrum-one-rpc.publicnode.com", "https://arb1.arbitrum.io/rpc"],
  sepolia: ["https://sepolia.drpc.org", "https://ethereum-sepolia-rpc.publicnode.com"],
  "base-sepolia": ["https://base-sepolia.drpc.org", "https://base-sepolia-rpc.publicnode.com", "https://sepolia.base.org"],
  "arbitrum-sepolia": ["https://arbitrum-sepolia.drpc.org", "https://arbitrum-sepolia-rpc.publicnode.com", "https://sepolia-rollup.arbitrum.io/rpc"],
};
/** The .env names the rest of the code reads, per EVM chain. */
const EVM_VARS: Record<string, [string, string]> = {
  ethereum: ["MAINNET_RPC_URL", "MAINNET_RPC_FALLBACK"],
  base: ["BASE_RPC_URL", "BASE_RPC_FALLBACK"],
  arbitrum: ["ARBITRUM_RPC_URL", "ARBITRUM_RPC_FALLBACK"],
  sepolia: ["SEPOLIA_RPC_URL", "SEPOLIA_RPC_FALLBACK"],
  "base-sepolia": ["BASE_SEPOLIA_RPC_URL", "BASE_SEPOLIA_RPC_FALLBACK"],
  "arbitrum-sepolia": ["ARBITRUM_SEPOLIA_RPC_URL", "ARBITRUM_SEPOLIA_RPC_FALLBACK"],
};
const TESTNETS = new Set(["sepolia", "base-sepolia", "arbitrum-sepolia"]);

/** The routing plan as .env names → values, from the provider keys `get` returns (empty if none). */
export function routingPlan(getRaw: (name: string) => string | undefined): Record<string, string> {
  // a key or URL copied with a stray space or newline would otherwise become part of the URL
  // (Alchemy then answers 401): every value is trimmed, and a blank one counts as unset
  const get = (name: string) => getRaw(name)?.trim() || undefined;
  const out: Record<string, string> = {};
  const set = (k: string, v: string) => v && (out[k] = v);
  // NEAR mainnet
  const dm = get("DRPC_NEAR_MAINNET_URL");
  const nearMain = [dm, get("BLOCKPI_NEAR_MAINNET_URL"), get("ALLTHATNODE_NEAR_MAINNET_URL"), "https://rpc.mainnet.fastnear.com", "https://near.drpc.org"];
  const nm = nearMain.find((x) => !!x);
  if (dm || get("BLOCKPI_NEAR_MAINNET_URL") || get("ALLTHATNODE_NEAR_MAINNET_URL")) {
    set("MAINNET_NEAR_RPC_URL", nm!);
    // transactions through BlockPI: it returns long calls (MPC signatures), which
    // dRPC doesn't; reads stay on dRPC
    set("MAINNET_NEAR_TX_RPC_URL", get("BLOCKPI_NEAR_MAINNET_URL") || nm!);
    set("MAINNET_NEAR_RPC_FALLBACK", join(nearMain.filter((x) => x !== nm)));
  }
  // NEAR testnet
  const dt = get("DRPC_NEAR_TESTNET_URL");
  if (dt) {
    set("NEAR_RPC_URL", dt);
    // transactions through a node that waits for the answer: dRPC doesn't return a call that takes a
    // while (an MPC signature), so the sender waited 90 s and resent (measured on Arbitrum Sepolia)
    set("NEAR_TX_RPC_URL", "https://rpc.testnet.fastnear.com");
    set("NEAR_RPC_FALLBACK", join(["https://rpc.testnet.fastnear.com", "https://near-testnet.drpc.org"]));
  }
  // EVM chains
  const alchemyMain = keyOf(get("ALCHEMY_MAINNET_KEY")), alchemyTest = keyOf(get("ALCHEMY_TESTNET_KEY"));
  const blockpi = keyOf(get("BLOCKPI_ETHEREUM_MAINNET_URL"));
  for (const [chain, [urlVar, fbVar]] of Object.entries(EVM_VARS)) {
    const test = TESTNETS.has(chain);
    const ak = test ? alchemyTest : alchemyMain;
    const main = ak ? `https://${ALCHEMY_HOST[chain]}.g.alchemy.com/v2/${ak}` : undefined;
    // BlockPI's free plan has no Ethereum Sepolia: All That Node backs Sepolia instead
    const second = chain === "sepolia" ? get("ALLTHATNODE_ETHEREUM_SEPOLIA_URL") : blockpi && BLOCKPI_HOST[chain] ? `https://${BLOCKPI_HOST[chain]}.blockpi.network/v1/rpc/${blockpi}` : undefined;
    if (!main && !second) continue;
    const list = [main, second, ...PUBLIC[chain]];
    const first = list.find((x) => !!x)!;
    set(urlVar, first);
    set(fbVar, join(list.filter((x) => x !== first)));
  }
  return out;
}

/** The order to ask nodes in now: main first, skipping any resting after a "rate limited" answer
 *  (all of them, if every one is resting). */
export function nodeOrder<T extends { url: string }>(nodes: T[], restUntil: Map<string, number>, now: number): T[] {
  const awake = nodes.filter((n) => (restUntil.get(n.url) ?? 0) <= now);
  return awake.length ? awake : nodes;
}

/** A node's host, safe to print (keys sit in the path). */
export const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return "node";
  }
};
