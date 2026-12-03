// What a running steward does for the swarm (ours too): send its signed status report to the feed
// every two minutes, and on testnet ask the demo runners for its daily test ETH. Network I/O only;
// the rules are in swarm.ts and testeth.ts. Never throws into the steward's own loop.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cfg, env, nearKey, REPO, setting } from "./config.js";
import { aiConfig, aiEnabled } from "./ai.js";
import { chainById } from "./chains.js";
import { log } from "./log.js";
import { REPORT, signNep413, signReport, type Report } from "./swarm.js";
import { TESTETH_RECIPIENT, testEthMessage } from "./testethmsg.js";

const feedUrl = () => env("STEAD_FEED_URL", "https://live.usestead.xyz").replace(/\/$/, "");
const version = (() => {
  try {
    return env("STEAD_VERSION", JSON.parse(readFileSync(join(REPO, "stewards", "package.json"), "utf8")).version);
  } catch {
    return "unknown";
  }
})();
/** Reports are on for testnet contracts; STEWARD_REPORTS=off turns them off, =on turns them on anywhere. */
export const reportsOn = (read: (n: string) => string | undefined = setting, network = cfg.nearNetwork) => {
  const v = read("STEWARD_REPORTS");
  return v === "on" ? true : v === "off" ? false : network !== "mainnet";
};

export function aiMode(): Report["ai"] {
  if (!aiEnabled()) return "off";
  const c = aiConfig();
  return c.attestation === "near-ai" && c.requireSignature ? "near-ai-signed" : "own";
}

/** One signed report for this steward: its strategy, settings and markets as it holds them now. */
export async function sendReport(label: string, account: string, strategy: string, settings: Record<string, number>, markets: number[], extra: Pick<Report, "wallet" | "moves"> = {}): Promise<boolean> {
  const r: Report = { v: 1, account, contract: cfg.contract, atMs: Date.now(), version, strategy, settings, markets, ai: aiMode(), ...(extra.wallet ? { wallet: extra.wallet } : {}), ...(extra.moves?.length ? { moves: extra.moves.slice(0, 3) } : {}) };
  try {
    const res = await fetch(`${feedUrl()}/swarm/report`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(signReport(nearKey(account), r)), signal: AbortSignal.timeout(10_000) });
    if (!res.ok && res.status !== 429) log(label, `status report not taken (${res.status}): ${(await res.text()).slice(0, 120)}`);
    return res.ok;
  } catch (e) {
    log(label, `status report not sent: ${(e as Error).message.split("\n")[0]}`);
    return false;
  }
}

/** A report every REPORT.everyMs; the first at once. Returns a function that sends now if due. */
export function reporter(label: string, account: string, read: () => { strategy: string; settings: Record<string, number>; markets: number[] } & Pick<Report, "wallet" | "moves">) {
  let lastAt = 0;
  return () => {
    if (!reportsOn() || Date.now() - lastAt < REPORT.everyMs) return;
    lastAt = Date.now();
    const s = read();
    // not taken (e.g. sent just before its registration landed): try again in a minute, not in REPORT.everyMs
    void sendReport(label, account, s.strategy, s.settings, s.markets, { wallet: s.wallet, moves: s.moves }).then((ok) => {
      if (!ok) lastAt = Date.now() - REPORT.everyMs + 60_000;
    });
  };
}

/** Test ETH for the steward's own home on each testnet chain it serves that has a demo runner
 *  (Base Sepolia, Arbitrum Sepolia): signed with its own key, once a day (the runner refuses more). */
export async function askTestEth(label: string, account: string, chainIds: number[]): Promise<void> {
  if (cfg.nearNetwork === "mainnet" || env("STEWARD_TESTETH", "on") === "off") return;
  for (const id of new Set(chainIds)) {
    const chain = chainById(id)?.key;
    if (chain !== "base-sepolia" && chain !== "arbitrum-sepolia" && chain !== "sepolia") continue;
    const atMs = Date.now();
    try {
      const s = signNep413(nearKey(account), testEthMessage(chain, account, atMs), TESTETH_RECIPIENT);
      const res = await fetch(`${feedUrl()}/demo/${chain}/testeth`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ account, publicKey: s.publicKey, signature: s.signature, nonce: s.nonce, atMs }), signal: AbortSignal.timeout(90_000) });
      const j = (await res.json().catch(() => ({}))) as { sent?: { hash?: string; wei?: string }; error?: string };
      log(label, res.ok ? `test ETH on ${chain} sent to its home: ${j.sent?.wei ? `${Number(j.sent.wei) / 1e18} ETH, ` : ""}${j.sent?.hash ?? "(no hash in the answer)"}` : `test ETH on ${chain}: ${j.error ?? res.status}`);
    } catch (e) {
      log(label, `test ETH on ${chain} not asked: ${(e as Error).message.split("\n")[0]}`);
    }
  }
}
