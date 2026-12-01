// npx tsx scripts/mainnet-panel.ts [--chains ethereum,base,arbitrum] [--once] [--every 300] [--out file] [--state file] [--backfill N] [--serve 8787] [--host 127.0.0.1]
//
// READ-ONLY feed for the front end's mainnet panel (see src/panel.ts). Runs a cycle every
// `--every` seconds, writes the feed JSON (atomically) and keeps its own state (known borrowers,
// last health factors, history) so coverage grows over time and survives a restart.
// `--serve` also serves the latest feed at GET /mainnet.json (CORS open, read-only).
// One feed per chain, each with its own state; Ethereum keeps the given file names, other chains add
// their name (mainnet-panel-base.json) and are served at /mainnet-<chain>.json.
// RPCs: Ethereum MAINNET_RPC_URL and MAINNET_RPC_FALLBACK, Base BASE_RPC_URL (comma lists), then public ones.
// No URL is ever printed.
import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { env, hasEnv, REPO } from "../src/config.js";
import { cycle, emptyState, panelClient, scrub, PANEL_MARKETS, type PanelFeed, type PanelMarket, type PanelState } from "../src/panel.js";

const arg = (name: string) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
const once = process.argv.includes("--once");
const everyS = Number(arg("--every") ?? 300);
const outBase = resolve(arg("--out") ?? join(REPO, "fork", "state", "mainnet-panel.json"));
const stateBase = resolve(arg("--state") ?? join(REPO, "fork", "state", "mainnet-panel-state.json"));
const backfillArg = arg("--backfill");
const port = arg("--serve");
const host = arg("--host") ?? "127.0.0.1";
const chains = (arg("--chains") ?? "ethereum").split(",").map((c) => c.trim()) as PanelMarket["chain"][];
for (const c of chains) if (!PANEL_MARKETS[c]) throw new Error(`unknown chain ${c} (known: ${Object.keys(PANEL_MARKETS).join(", ")})`);

const list = (...names: string[]) => names.flatMap((n) => (hasEnv(n) ? env(n).split(",") : [])).map((u) => u.trim()).filter(Boolean);
const RPCS: Record<PanelMarket["chain"], string[]> = {
  // public nodes that serve the panel's 2,000-block log reads a week back (checked 2026-12-01; dRPC's
  // free node caps a log range at 100 blocks, publicnode refuses older ranges as "archive")
  ethereum: [...new Set([...list("MAINNET_RPC_URL", "MAINNET_RPC_FALLBACK"), "https://ethereum-rpc.publicnode.com", "https://rpc.mevblocker.io", "https://rpc.flashbots.net"])],
  base: [...new Set([...list("BASE_RPC_URL", "BASE_RPC_FALLBACK"), "https://base-rpc.publicnode.com", "https://mainnet.base.org"])],
  // Arbitrum: Arbitrum's own node serves 40,000-block log ranges a week back; publicnode, dRPC and
  // BlockPI refuse them, so only the keyed main node goes before it
  arbitrum: [...new Set([...list("ARBITRUM_RPC_URL").filter((u) => !/blockpi|drpc|publicnode/.test(u)), "https://arb1.arbitrum.io/rpc"])],
};
/** Ethereum keeps the given path; another chain adds its name before the extension. */
const named = (path: string, c: PanelMarket["chain"]) => (c === "ethereum" ? path : path.replace(/(\.json)?$/, `-${c}.json`));

function save(path: string, data: unknown) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, JSON.stringify(data, null, 1));
  renameSync(`${path}.tmp`, path);
}

type Feed = { market: PanelMarket; rpc: ReturnType<typeof panelClient>; out: string; statePath: string; state: PanelState; latest?: PanelFeed; lastError?: string; busy: boolean };
const feeds: Feed[] = chains.map((c) => {
  const out = named(outBase, c);
  const statePath = named(stateBase, c);
  return {
    market: PANEL_MARKETS[c],
    rpc: panelClient(RPCS[c], c),
    out,
    statePath,
    state: existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : emptyState(),
    latest: existsSync(out) ? JSON.parse(readFileSync(out, "utf8")) : undefined,
    busy: false,
  };
});
const usd = (x: number) => `$${Math.round(x).toLocaleString("en-US")}`;

async function runOnce(f: Feed) {
  if (f.busy) return; // a slow cycle (the first backfill) never overlaps the next
  f.busy = true;
  const t0 = Date.now();
  // work on a copy: a failed cycle leaves the saved state as it was
  const next: PanelState = JSON.parse(JSON.stringify(f.state));
  try {
    const feed = await cycle(f.rpc, next, { market: f.market, ...(backfillArg ? { backfill: Number(backfillArg) } : {}) });
    f.state = next;
    f.latest = feed;
    f.lastError = undefined;
    save(f.statePath, f.state);
    save(f.out, feed);
    const s = feed.summary;
    console.log(
      `${feed.generated} ${f.market.name} block ${feed.block} · ${feed.coverage.borrowers} borrowers tracked · ${s.nearTrigger} near the trigger (${s.belowTrigger} below) · ` +
        `24 h: ${s.triggers24h} crossed 1.15, ${s.liquidations24h} Aave liquidations, bonus paid ${usd(s.bonusPaid24hUsd)}` +
        (s.compared24h ? `, Stead would have charged ${usd(s.steadPremium24hUsd)} on ${s.compared24h} of them` : "") +
        ` · ${((Date.now() - t0) / 1000).toFixed(0)} s`,
    );
  } catch (e) {
    f.lastError = scrub(e);
    console.error(`${new Date().toISOString()} ${f.market.name} cycle failed (state kept, retry next cycle): ${f.lastError}`);
  } finally {
    f.busy = false;
  }
}
const runAll = async () => {
  for (const f of feeds) await runOnce(f); // one chain at a time: the public RPCs are shared
};

console.log(`READ-ONLY · Aave V3 mainnet · ${feeds.map((f) => `${f.market.name} (${RPCS[f.market.chain].length} RPCs, feed ${f.out})`).join(" · ")}${port ? ` · serving http://${host}:${port}/mainnet.json` : ""}`);
if (port) {
  createServer((req, res) => {
    const headers = { "access-control-allow-origin": "*", "content-type": "application/json", "cache-control": "public, max-age=60" };
    if (req.method !== "GET") return void res.writeHead(405, headers).end('{"error":"read-only"}');
    // /mainnet.json is Ethereum (as before); /mainnet-<chain>.json any other chain this process runs
    const m = req.url?.split("?")[0].match(/^\/mainnet(?:-([a-z]+))?\.json$/);
    const f = m ? feeds.find((x) => x.market.chain === (m[1] ?? "ethereum")) : undefined;
    if (f) {
      if (!f.latest) return void res.writeHead(503, headers).end('{"error":"first cycle still running"}');
      return void res.writeHead(200, headers).end(JSON.stringify(f.latest));
    }
    if (req.url === "/health") return void res.writeHead(200, headers).end(JSON.stringify(Object.fromEntries(feeds.map((x) => [x.market.chain, { ok: !x.lastError, generated: x.latest?.generated, block: x.latest?.block, lastError: x.lastError }]))));
    res.writeHead(404, headers).end('{"error":"not found"}');
  }).listen(Number(port), host);
}

await runAll();
if (once) process.exit(feeds.some((f) => f.lastError) ? 1 : 0);
setInterval(runAll, everyS * 1000);
