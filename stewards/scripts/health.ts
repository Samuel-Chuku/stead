// The health watcher: every 2 minutes, a few cheap reads (balances, the demo runners' status, the
// reporters' latest verified reads), the alerts they raise (src/health.ts), /health.json for the site,
// and, when TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are set, a message when an alert appears or clears.
// Read-only: no key, no transaction.
//
//   HEALTH_ETH="demo reserve@base-sepolia:0xabc…:0.3;…"   name@chain:address:floor ETH
//   HEALTH_NEAR="reporter.steadfi.testnet:15;…"          account:floor NEAR (.testnet or .near)
//   HEALTH_RUNNERS="sepolia=http://demo-runner:8789,…"   chain=runner URL
//   HEALTH_REPORTERS="reporter.steadfi.testnet"          accounts whose verified reads are watched
//   npx tsx scripts/health.ts [--serve 8790] [--host 0.0.0.0] [--every 120]
import { createServer } from "node:http";
import { chainByKey, type ChainKey } from "../src/chains.js";
import { alertsFrom, diffAlerts, summaryLine, type Alert, type HealthReads } from "../src/health.js";
import { scrub } from "../src/chainread.js";

const arg = (n: string) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : undefined);
const port = arg("--serve");
const host = arg("--host") ?? "127.0.0.1";
const everyS = Number(arg("--every") ?? 120);
const list = (v: string | undefined, sep = ";") => (v ?? "").split(sep).map((s) => s.trim()).filter(Boolean);

const toWei = (eth: string) => BigInt(Math.round(Number(eth) * 1e6)) * 10n ** 12n;

const ETH = list(process.env.HEALTH_ETH).map((s) => {
  const [nameChain, address, floor] = s.split(":");
  const [name, chain] = nameChain.split("@");
  return { name, chain, address, floorWei: toWei(floor) };
});
const NEARS = list(process.env.HEALTH_NEAR).map((s) => {
  const [account, floor] = s.split(":");
  return { account, floorYocto: BigInt(Math.round(Number(floor) * 1000)) * 10n ** 21n };
});
const RUNNERS = list(process.env.HEALTH_RUNNERS, ",").map((s) => {
  const [chain, url] = [s.slice(0, s.indexOf("=")), s.slice(s.indexOf("=") + 1)];
  return { chain, url };
});
const REPORTERS = list(process.env.HEALTH_REPORTERS, ",");
const TG = process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID ? { token: process.env.TELEGRAM_BOT_TOKEN, chat: process.env.TELEGRAM_CHAT_ID } : null;

const timed = (url: string, init: RequestInit = {}, ms = 10_000) => fetch(url, { ...init, signal: AbortSignal.timeout(ms) });
const rpc = async (url: string, method: string, params: unknown) => ((await (await timed(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json()) as any);
const nearRpc = (account: string) => (account.endsWith(".near") ? "https://rpc.mainnet.fastnear.com" : "https://rpc.testnet.fastnear.com");

async function ethBalance(chain: string, address: string): Promise<bigint | null> {
  for (const url of chainByKey(chain as ChainKey)?.rpcs ?? []) {
    try {
      const j = await rpc(url, "eth_getBalance", [address, "latest"]);
      if (j.result) return BigInt(j.result);
    } catch {
      /* next node */
    }
  }
  return null;
}
async function nearBalance(account: string): Promise<bigint | null> {
  try {
    const j = await rpc(nearRpc(account), "query", { request_type: "view_account", finality: "final", account_id: account });
    return j.result ? BigInt(j.result.amount) : null;
  } catch {
    return null;
  }
}
/** The reporter's latest verified reads, newest first: did OutLayer deliver? (pending ones are skipped) */
async function verifiedReads(reporter: string): Promise<boolean[]> {
  const testnet = reporter.endsWith(".testnet");
  const txs: any = await (await timed(`https://tx.${testnet ? "test" : "main"}.fastnear.com/v0/account`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ account_id: reporter, is_signer: true, limit: 12 }) })).json();
  const out: boolean[] = [];
  for (const t of txs.account_txs ?? []) {
    if (out.length >= 5) break;
    const j = await rpc(`https://archival-rpc.${testnet ? "testnet" : "mainnet"}.fastnear.com`, "EXPERIMENTAL_tx_status", { tx_hash: t.transaction_hash, sender_account_id: reporter, wait_until: "FINAL" }).catch(() => null);
    const res = j?.result;
    if (!res || res.transaction.actions?.[0]?.FunctionCall?.method_name !== "request_verified") continue;
    const logs = res.receipts_outcome.flatMap((o: any) => o.outcome.logs as string[]).join("\n");
    if (/Execution promise failed|verified read refused or unreadable/.test(logs)) out.push(false);
    else if (/health_verified|topup_verified|escrow_proven|"event":"[a-z_]*verified/.test(logs)) out.push(true);
    else if (res.receipts_outcome.length > 3) out.push(true); // delivered, nothing to apply
  }
  return out;
}

let latest: { generated: number; summary: ReturnType<typeof summaryLine>; alerts: Alert[] } = { generated: 0, summary: { level: "ok", text: "first check pending" }, alerts: [] };
let raisedKeys: string[] = [];
const misses = new Map<string, number>();
async function telegram(text: string) {
  if (!TG) return;
  try {
    await timed(`https://api.telegram.org/bot${TG.token}/sendMessage`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: TG.chat, text, disable_web_page_preview: true }) });
  } catch (e) {
    console.error(`${new Date().toISOString()} telegram failed: ${scrub((e as Error).message)}`);
  }
}

async function check() {
  const reads: HealthReads = {
    eth: await Promise.all(ETH.map(async (b) => ({ name: b.name, chain: b.chain, wei: await ethBalance(b.chain, b.address), floorWei: b.floorWei }))),
    near: await Promise.all(NEARS.map(async (a) => ({ account: a.account, yocto: await nearBalance(a.account), floorYocto: a.floorYocto }))),
    runners: await Promise.all(
      RUNNERS.map(async (x) => {
        const st = await timed(`${x.url}/demo/status`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
        // down only after two missed checks in a row: a runner restarting isn't an outage
        misses.set(x.chain, st ? 0 : (misses.get(x.chain) ?? 0) + 1);
        return { chain: x.chain, status: st ?? ((misses.get(x.chain) ?? 0) < 2 ? { paused: false, slots: [] } : null) };
      }),
    ),
    outlayer: await Promise.all(REPORTERS.map(async (r) => ({ reporter: r, recent: await verifiedReads(r).catch(() => []) }))),
  };
  const alerts = alertsFrom(reads, Date.now());
  const { raised, cleared } = diffAlerts(raisedKeys, alerts);
  raisedKeys = alerts.map((a) => a.key);
  latest = { generated: Date.now(), summary: summaryLine(alerts), alerts };
  for (const a of raised) {
    console.log(`${new Date().toISOString()} ALERT ${a.text}`);
    await telegram(`Stead ${a.level === "down" ? "DOWN" : "warning"}: ${a.text}`);
  }
  for (const k of cleared) {
    console.log(`${new Date().toISOString()} cleared ${k}`);
    await telegram(`Stead: cleared (${k})`);
  }
  if (!raised.length && !cleared.length) console.log(`${new Date().toISOString()} ${latest.summary.text} (${alerts.length} open)`);
}

if (port)
  createServer((req, res) => {
    const h = { "content-type": "application/json", "cache-control": "no-store", "access-control-allow-origin": "*" };
    if (req.url?.split("?")[0] === "/health.json") return void res.writeHead(200, h).end(JSON.stringify(latest, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
    res.writeHead(404, h).end('{"error":"not found"}');
  }).listen(Number(port), host);
console.log(`health watcher · ${ETH.length} balances, ${NEARS.length} NEAR accounts, ${RUNNERS.length} runners, ${REPORTERS.length} reporters · every ${everyS} s · telegram ${TG ? "on" : "off"}`);
for (;;) {
  await check().catch((e) => console.error(`${new Date().toISOString()} check failed: ${scrub((e as Error).message)}`));
  await new Promise((ok) => setTimeout(ok, everyS * 1000));
}
