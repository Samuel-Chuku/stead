// A steward's treasury, read and quote only (nothing moves):
//   NEAR_NETWORK=mainnet npx tsx scripts/treasury.ts deep.usestead.near
//   NEAR_NETWORK=mainnet npx tsx scripts/treasury.ts deep.usestead.near --need 0.006 arbitrum:ETH [--window 300]
//   ... --need 0.0003 arbitrum:ETH --move [--from base:ETH] [--via unwrap] [--key <k>]   (MAINNET, real funds:
//   asks y/N before each move; the steward's NEAR key signs; limits $25/move, $100/day, 300 bps by default)
// Prints what it holds on every chain and NEAR, its measured timings, and every way it could bring the
// need to that chain: cost, time (its AI call included when STEWARD_AI_PER_AUCTION=true), feasible or not.
import { cfg } from "../src/config.js";
import { deriveHome, mpcAccount } from "../src/mpcsign.js";
import { assetByKey, describeInventory, type AssetKey } from "../src/treasury.js";
import { survey, timingsFor } from "../src/treasuryio.js";
import { aiEnabled } from "../src/ai.js";
import { createInterface } from "node:readline/promises";
import { executeMove, limitsFromEnv } from "../src/mover.js";
import { realMoveDeps } from "../src/moverio.js";

const args = process.argv.slice(2);
const account = args[0];
if (!account || account.startsWith("--")) throw new Error("usage: treasury.ts <steward NEAR account> [--need <amount> <chain:SYMBOL>] [--window <s>]");
const opt = (n: string) => (args.includes(n) ? args[args.indexOf(n) + 1] : undefined);
const network = cfg.nearNetwork === "mainnet" ? "mainnet" : "testnet";
const home = await deriveHome(account, mpcAccount(network));
const name = account.split(".")[0];
const t = timingsFor(name);
const needAt = args.indexOf("--need");
const key = (needAt >= 0 ? args[needAt + 2] : "arbitrum:ETH") as AssetKey;
const asset = assetByKey(key, network);
if (!asset) throw new Error(`${key} is not in the ${network} token set`);
const amount = needAt >= 0 ? Number(args[needAt + 1]) : 0.006;
const units = BigInt(Math.round(amount * 10 ** Math.min(asset.decimals, 9))) * 10n ** BigInt(Math.max(0, asset.decimals - 9));
const windowS = Number(opt("--window") ?? 180);
const pair = asset.symbol === "ETH" ? `${asset.chain}:WETH` : asset.symbol === "WETH" ? `${asset.chain}:ETH` : null;
const accept = [key, ...(pair ? [pair as AssetKey] : [])];
const aiOn = aiEnabled() && process.env.STEWARD_AI_PER_AUCTION === "true";

const s = await survey({ home, near: account }, { accept, units, timeLeftMs: windowS * 1000 }, network, t, aiOn);
const f = (u: bigint) => (Number(u) / 10 ** asset.decimals).toPrecision(4);
console.log(`${account} · home ${home} · ${network}${network === "testnet" ? " (routes priced on mainnet; nothing can move)" : ""}`);
console.log(`holds: ${describeInventory(s.inventory, network)}`);
console.log(`timings (p90): AI ${(t.p90("ai") / 1000).toFixed(1)} s over ${t.count("ai")} calls · signing on ${asset.chain} ${(s.time.finalStep / 1000).toFixed(0)} s${t.count(`sign:${asset.chain}`) ? "" : " (default, not yet measured)"} · AI reserve ${(s.time.aiReserve / 1000).toFixed(1)} s${aiOn ? "" : " (AI not asked per auction)"}`);
console.log(`need: ${amount} ${key} within ${windowS} s · could bring ${f(s.capacity)} in time`);
for (const p of s.plans.slice(0, 5)) console.log(`  ${p.feasible ? "✔" : "✘"} ${p.why} · covers ${f(p.covers)} · ~${Math.round(p.ms / 1000)} s`);
for (const n of s.noRoute) console.log(`  no route: ${n}`);

if (args.includes("--move")) {
  if (network !== "mainnet") throw new Error("--move is mainnet only: NEAR Intents has no testnet");
  const forced = opt("--from") as AssetKey | undefined;
  const best = s.plans.find((p) => p.feasible && p.steps.some((x) => x.do === "move"));
  const moves = forced
    ? [{ from: forced, via: opt("--via") === "unwrap" ? ("unwrap" as const) : undefined, amountOut: units }]
    : (best?.steps ?? []).filter((x): x is Extract<typeof x, { do: "move" }> => x.do === "move").map((m) => ({ from: m.from, via: m.via, amountOut: m.amountOut }));
  if (!moves.length) throw new Error("no move to make: the need is covered where it is, or no route arrives in time");
  const limits = limitsFromEnv();
  const deps = realMoveDeps({ name, home, near: account });
  console.log(`limits: $${limits.maxUsdPerMove}/move, $${limits.maxUsdPerDay}/day (spent today $${deps.spentTodayUsd().toFixed(2)}), ${limits.maxCostBps} bps`);
  for (const m of moves) {
    const k = opt("--key") ?? `cli:${new Date().toISOString().slice(0, 16)}:${m.from}>${key}`;
    const dest = key.startsWith("near:") ? account : home;
    console.log(`\nMOVE (real funds): ${m.via ? "unwrap WETH, then " : ""}${m.from} → ${f(m.amountOut)} ${key}, delivered to ${dest} (own), refund to own · key ${k}`);
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const yes = (await rl.question("  send on MAINNET? (y/N) ")).trim().toLowerCase() === "y";
    rl.close();
    if (!yes) {
      console.log("  skipped");
      continue;
    }
    const r = await executeMove({ key: k, from: m.from, via: m.via, to: key, amountOut: m.amountOut, budgetMs: 10 * 60_000 }, { name, home, near: account }, deps, limits, t);
    const bits: string[] = [r.state];
    if (r.usd !== undefined) bits.push(`$${r.usd.toFixed(2)} in`);
    if (r.costBps !== undefined) bits.push(`${r.costBps.toFixed(0)} bps`);
    if (r.depositTx) bits.push(`deposit ${r.depositTx}`);
    if (r.deliveryTxs?.length) bits.push(`delivered ${r.deliveryTxs.join(" ")}`);
    if (r.signMs) bits.push(`signed ${Math.round(r.signMs / 1000)} s`);
    if (r.deliverMs) bits.push(`delivery ${Math.round(r.deliverMs / 1000)} s`);
    if (r.note) bits.push(r.note);
    console.log(`  ${bits.join(" · ")}`);
  }
}
