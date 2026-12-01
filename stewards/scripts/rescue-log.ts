// npx tsx scripts/rescue-log.ts --rescue 8 [--contract sepolia-demo.steadfi.testnet] [--out file] [--raw file]
// npx tsx scripts/rescue-log.ts --rescue 81 --contract app.usestead.near   (NEAR mainnet + Ethereum mainnet, public nodes only)
//
// READ-ONLY. Rebuilds one real rescue's event log from the chains, for the front end's replay:
//  - the contract's transactions in the rescue's time window (FastNEAR's transaction API, public;
//    NearBlocks as the fallback),
//  - each transaction's EVENT_JSON logs and the contract's own records at the right blocks
//    (NEAR archival RPC, public),
//  - the position address's token transfers on its own chain (Blockscout API, else the chain's nodes).
// Every event in the output carries the transaction it came from. No keys, no transactions sent.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { reader, scrub } from "../src/chainread.js";
import { env, hasEnv } from "../src/config.js";
import { recordRescue } from "../src/recorder.js";
import { BLOCKSCOUT_ETHEREUM } from "../src/chainread.js";

const REPO = resolve(dirname(new URL(import.meta.url).pathname), "..", "..");
const arg = (n: string) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : undefined);
const rid = Number(arg("--rescue"));
if (!Number.isInteger(rid)) throw new Error("usage: --rescue <id>");
const contract = arg("--contract") ?? "sepolia-demo.steadfi.testnet";
const out = resolve(arg("--out") ?? join(REPO, "web", "public", "replays", `${contract.split(".")[0]}-rescue-${rid}.json`));
const rawOut = arg("--raw");
// the project's own testnet node (archival, from .env) first when set; public nodes otherwise
const own = hasEnv("QUICKNODE_NEAR_TESTNET_URL") ? [env("QUICKNODE_NEAR_TESTNET_URL")] : [];
const rd = reader("stead-rescue-log", { current: own, archival: own });

/** The rescue's own record gives its window (opening, end, buy-back window): only that window's
 *  transactions are read, never a steward's whole history. Testnet: the project's own node first when
 *  set, else public nodes; mainnet: public NEAR mainnet nodes and Ethereum Blockscout. Read only. */
async function main() {
  const main = contract.endsWith(".near");
  const r = main ? reader("stead-rescue-log", {}, { net: "mainnet", blockscout: BLOCKSCOUT_ETHEREUM }) : rd;
  const log = await recordRescue(r, contract, rid, undefined, rawOut ? (inputs) => writeFileSync(resolve(rawOut), JSON.stringify(inputs, null, 1)) : undefined);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(log, null, 1));
  console.log(`${log.events.length} events, outcome ${log.outcome} → ${out}`);
}

main().catch((e) => {
  console.error(scrub(e));
  process.exit(1);
});
