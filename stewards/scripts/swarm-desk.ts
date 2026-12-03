// The swarm desk (testnet only): creates steward accounts <name>-<strategy>.swarm.steadfi.testnet for
// people who start their own steward from the site. It holds one key, swarm.steadfi.testnet's, and
// can only create sub-accounts of it and give them a little of its testnet NEAR. It never sees a
// steward's private key: the request carries only the public key, signed by the person's own wallet.
//   npx tsx scripts/swarm-desk.ts [--port 8790] [--host 127.0.0.1]
// Reached through the live feed at /swarm/name and /swarm/create.
//   GET  /swarm/name?name=alice&strategy=patient  → the account, whether it's free
//   POST /swarm/create                            → { account, tx } (the same answer again for a retry)
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { cfg, env } from "../src/config.js";
import { reader } from "../src/chainread.js";
import { createSubAccount } from "../src/near.js";
import { deriveHome, mpcAccount } from "../src/mpcsign.js";
import { checkCreateLimits, checkCreateRequest, freshDesk, nameProblem, recordCreating, settleCreating, SWARM, swarmAccount, type DeskState } from "../src/swarm.js";

if (cfg.nearNetwork !== "testnet") throw new Error("the swarm desk runs on testnet only");
const argv = process.argv.slice(2);
const arg = (n: string, d: string) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : d);
const PORT = Number(arg("--port", "8790"));
const HOST = arg("--host", "127.0.0.1");
const PARENT = SWARM.parent.testnet;
const STATE = env("SWARM_DESK_STATE", "/app/state-swarm/desk.json");
const ORIGINS = env("SWARM_ALLOWED_ORIGINS", "https://app.usestead.xyz,http://127.0.0.1:4173,http://localhost:5173").split(",").map((s) => s.trim()).filter(Boolean);
const rd = reader("stead-swarm-desk", {});

const st: DeskState = existsSync(STATE) ? { ...freshDesk(), ...JSON.parse(readFileSync(STATE, "utf8")) } : freshDesk();
function save() {
  mkdirSync(dirname(STATE), { recursive: true });
  writeFileSync(`${STATE}.tmp`, JSON.stringify(st, null, 1));
  renameSync(`${STATE}.tmp`, STATE);
}

const q = (params: object) => rd.rpc("query", { finality: "final", ...params }, rd.nodes.current, 2);
const missing = (e: unknown) => /does not exist|UNKNOWN_ACCOUNT|UNKNOWN_ACCESS_KEY|doesn't exist/i.test(String((e as Error)?.message ?? e));
async function accountYocto(id: string): Promise<bigint | null> {
  try {
    return BigInt((await q({ request_type: "view_account", account_id: id })).amount);
  } catch (e) {
    if (missing(e)) return null;
    throw e;
  }
}
async function keyPermission(id: string, publicKey: string): Promise<"full" | "limited" | null> {
  try {
    const r = await q({ request_type: "view_access_key", account_id: id, public_key: publicKey });
    return r.permission === "FullAccess" ? "full" : "limited";
  } catch (e) {
    if (missing(e)) return null;
    throw e;
  }
}

/** Settle any "creating" left by a crash from the chain, before serving. */
async function recover() {
  for (const rec of Object.values(st.accounts).filter((a) => a.state === "creating")) {
    const exists = (await accountYocto(rec.account)) !== null;
    const v = settleCreating(rec, { exists, hasKey: exists && (await keyPermission(rec.account, rec.publicKey)) !== null });
    if (v === "created") rec.state = "created";
    else if (v === "taken") delete st.accounts[rec.account];
    else {
      console.log(`${rec.account}: left half-done; sending it now`);
      rec.tx = await createSubAccount(PARENT, rec.account, rec.publicKey, SWARM.fundYocto);
      rec.state = "created";
    }
    save();
  }
}

async function homeOf(account: string): Promise<string | null> {
  return deriveHome(account, mpcAccount("testnet")).catch(() => null);
}

async function create(body: string): Promise<{ status: number; json: unknown }> {
  const now = Date.now();
  const v = checkCreateRequest(body, st, now, PARENT);
  if (!v.ok) return { status: v.status, json: { error: v.error } };
  try {
    // the signer must be the owner's full-access key (a function-call key can't vouch for a person)
    if ((await keyPermission(v.req.owner, v.req.ownerPublicKey)) !== "full") return { status: 403, json: { error: `that key is not a full-access key of ${v.req.owner}` } };
    const parentYocto = (await accountYocto(PARENT)) ?? 0n;
    const lim = checkCreateLimits(st, v.account, v.req, now, parentYocto);
    if (!lim.ok) return { status: lim.status, json: { error: lim.error } };
    if ("already" in lim) {
      if (lim.already.state === "creating") await recover();
      const rec = st.accounts[v.account];
      return rec ? { status: 200, json: { account: rec.account, tx: rec.tx ?? null, home: await homeOf(rec.account), again: true } } : { status: 409, json: { error: "that name is taken" } };
    }
    if ((await accountYocto(v.account)) !== null) return { status: 409, json: { error: "that name is taken" } };
    recordCreating(st, v.account, v.req, now);
    save();
    const tx = await createSubAccount(PARENT, v.account, v.req.publicKey, SWARM.fundYocto);
    st.accounts[v.account] = { ...st.accounts[v.account], state: "created", tx };
    save();
    console.log(`created ${v.account} for ${v.req.owner}: ${tx}`);
    return { status: 200, json: { account: v.account, tx, home: await homeOf(v.account) } };
  } catch (e) {
    // a send that may have gone out stays "creating": the next request or restart settles it from the chain
    console.log(`create ${v.account}: ${(e as Error).message.split("\n")[0]}`);
    return { status: 503, json: { error: "NEAR testnet didn't answer: try again in a minute (nothing is sent twice)" } };
  }
}

async function name(url: URL): Promise<{ status: number; json: unknown }> {
  const n = url.searchParams.get("name") ?? "", s = url.searchParams.get("strategy") ?? "";
  const problem = nameProblem(n, s);
  if (problem) return { status: 200, json: { ok: false, problem } };
  const account = swarmAccount(n, s, PARENT);
  try {
    const free = (await accountYocto(account)) === null && !st.accounts[account];
    return { status: 200, json: { ok: free, account, problem: free ? null : "that name is taken", home: free ? await homeOf(account) : null } };
  } catch {
    return { status: 503, json: { error: "NEAR testnet didn't answer" } };
  }
}

function headersFor(req: IncomingMessage) {
  const h: Record<string, string> = { "content-type": "application/json", "cache-control": "no-store", vary: "origin" };
  const o = req.headers.origin;
  if (o && ORIGINS.includes(o)) Object.assign(h, { "access-control-allow-origin": o, "access-control-allow-methods": "GET, POST", "access-control-allow-headers": "content-type" });
  return h;
}
const send = (res: ServerResponse, h: Record<string, string>, r: { status: number; json: unknown }) => res.writeHead(r.status, h).end(JSON.stringify(r.json));

await recover().catch((e) => console.log(`recovery postponed: ${(e as Error).message.split("\n")[0]}`));
createServer((req, res) => {
  const h = headersFor(req);
  const url = new URL(req.url ?? "/", "http://desk");
  if (req.method === "OPTIONS") return void res.writeHead(204, h).end();
  if (req.method === "GET" && url.pathname === "/swarm/name") return void name(url).then((r) => send(res, h, r));
  if (req.method === "GET" && url.pathname === "/swarm/desk") return void send(res, h, { status: 200, json: { parent: PARENT, today: st.day === new Date().toISOString().slice(0, 10) ? st.today : 0, perDay: SWARM.perDay, accounts: Object.keys(st.accounts).length } });
  if (req.method === "POST" && url.pathname === "/swarm/create") {
    // only the site may ask (the signed request is the real check; this keeps other pages from posting)
    if (!req.headers.origin || !ORIGINS.includes(req.headers.origin)) return void send(res, h, { status: 403, json: { error: "ask from the Stead site" } });
    let body = "";
    req.on("data", (c: Buffer) => {
      body += c.toString();
      if (body.length > SWARM.maxBody) req.destroy();
    });
    req.on("end", () => void create(body).then((r) => send(res, h, r)));
    return;
  }
  send(res, h, { status: 404, json: { error: "not found" } });
}).listen(PORT, HOST);
console.log(`swarm desk · testnet · parent ${PARENT} · ${Object.keys(st.accounts).length} accounts so far · http://${HOST}:${PORT}`);
