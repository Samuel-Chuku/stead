// The swarm's shared, browser-safe pieces: names, the text a wallet signs to ask for an account,
// and the settings file a new steward runs with. Used by the run page and by the swarm desk.

export const SWARM_PARENT_TESTNET = "swarm.steadfi.testnet";
/** The strategies offered (hedged needs an account on a perpetuals venue: not offered). */
export const SWARM_STRATEGIES = ["patient", "swift", "deep", "pool"] as const;
export type Strategy = (typeof SWARM_STRATEGIES)[number];
/** Names nobody can take: Stead's own stewards and accounts, and words that would pass as official. */
export const RESERVED = new Set(["stead", "steadfi", "usestead", "official", "admin", "team", "support", "patient", "swift", "deep", "pool", "hedged", "reporter", "borrower", "demo", "keeper", "swarm", "owner", "app"]);
const NAME = /^[a-z0-9]{2,20}$/;

export const swarmAccount = (name: string, strategy: string, parent = SWARM_PARENT_TESTNET) => `${name}-${strategy}.${parent}`;

/** Why a name can't be used, or null. */
export function nameProblem(name: unknown, strategy: unknown): string | null {
  if (typeof name !== "string" || !NAME.test(name)) return "a name is 2–20 lowercase letters or digits";
  if (RESERVED.has(name)) return `"${name}" is reserved`;
  if (typeof strategy !== "string" || !(SWARM_STRATEGIES as readonly string[]).includes(strategy)) return `the strategy is one of ${SWARM_STRATEGIES.join(", ")}`;
  return null;
}

/** The text the person's wallet signs: the exact account and the exact key, so a signature can't be
 *  reused for another name or another key. */
export const createMessage = (account: string, publicKey: string, atMs: number) => `Stead: create the steward account ${account} with the key ${publicKey} (${atMs})`;

/** The default contract a swarm steward joins, and its markets. */
export const SWARM_CONTRACT = "multi.steadfi.testnet";

/** The steward's settings file (`.env.swarm`). The private key is in it: it never leaves the
 *  person's machine (made in their browser or by steward-init). */
export function swarmEnvFile(o: { account: string; strategy: Strategy; privateKey: string; contract?: string; markets?: string }): string {
  return [
    "# Your Stead steward (testnet). Keep this file private: it holds the steward account's key.",
    "NEAR_NETWORK=testnet",
    `NEAR_CONTRACT_ID=${o.contract ?? SWARM_CONTRACT}`,
    `STEWARD_ACCOUNT=${o.account}`,
    `STEWARD_STRATEGY=${o.strategy}`,
    `NEAR_PRIVATE_KEY=${o.privateKey}`,
    "# EVM transactions are signed by NEAR's MPC network for this account: no EVM key anywhere",
    "STEWARD_SIGNER=mpc",
    "# Base Sepolia (market 0) and Arbitrum Sepolia (market 1): WETH collateral, topped up with the home's ETH",
    `STEAD_MARKETS=${o.markets ?? "0,1"}`,
    "STEWARD_TOPUP_FROM_ETH=true",
    "# the most it puts into one rescue",
    "STEWARD_CAPACITY=WETH:0.02",
    "STEWARD_RESCUE_FEED=https://live.usestead.xyz",
    "STEWARD_INTERVAL_MS=3000",
    "STEWARD_IDLE_INTERVAL_MS=15000",
    "# optional AI tuning with your own key (see stewards/README.md): AI_API_KEY=…",
    "",
  ].join("\n");
}
