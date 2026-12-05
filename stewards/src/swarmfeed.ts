// The feed's side of the swarm: take stewards' signed status reports and serve /stewards.json for
// the site's Stewards board. A report is kept only after its signature checks, its key is an access
// key of its account, and the account is a registered, non-removed steward of a contract this feed
// follows. Capital is never taken from a report: each steward's home is read on chain. Holds no keys.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createPublicClient, http, parseAbi, type Address } from "viem";
import { chainByKey } from "./chains.js";
import { addressFromDerivedKey, HOME_PATH } from "./mpccore.js";
import { acceptReport, checkReport, freshReports, livenessOf, REPORT, tagOf, type Liveness, type Report, type ReportState } from "./swarm.js";

export type ChainIo = {
  /** A view call on a NEAR contract. */
  view: (contract: string, method: string, args: object) => Promise<any>;
  /** True when publicKey is an access key of account (false when the account or key doesn't exist). */
  hasKey: (account: string, publicKey: string) => Promise<boolean>;
  /** ETH and the chain's collateral token (smallest units) of an address on an EVM testnet. */
  balances: (chain: CapitalChain, address: Address) => Promise<{ eth: bigint; units: bigint }>;
  /** True when an EVM transaction hash is on that testnet (a reported move's hash, checked before it is linked). */
  txFound?: (chain: CapitalChain, hash: string) => Promise<boolean>;
};

export type StewardEntry = {
  account: string;
  tag: "STEAD" | "SWARM" | "OUTSIDE";
  contracts: string[];
  removed: boolean;
  liveness: Liveness;
  lastReportAtMs: number | null;
  report: Report | null;
  home: string | null;
  /** The wallet a Stead steward reports signing with (its own EVM key); its capital there is added to its home's. */
  wallet: string | null;
  /** Read on chain, never from a report: smallest units as decimal strings, with when it was read. */
  capital: { chain: string; eth: string; asset: string; units: string; decimals: number }[];
  capitalAtMs: number | null;
  /** Where each EVM hash of its reported moves really is, read on chain: a venue lists the delivery and
   *  any excess it returned on the source chain together, so the board links each to its own chain. */
  hashChains: Record<string, string>;
};

const ROLES_MS = 5 * 60_000;
const ROLES_FRESH_MS = 30_000;
const KEY_MS = 10 * 60_000;
const CAPITAL_MS = 5 * 60_000;
const MAX_STEWARDS = 300;
/** The chains the swarm's contracts serve, and the collateral each tops up with. */
export const CAPITAL_ASSETS = {
  "base-sepolia": { asset: "WETH", decimals: 18, token: "0x4200000000000000000000000000000000000006" },
  "arbitrum-sepolia": { asset: "WETH", decimals: 18, token: "0x1dF462e2712496373A347f8ad10802a5E95f053D" },
  // Aave's Sepolia test LINK (the sepolia-demo market's collateral)
  sepolia: { asset: "LINK", decimals: 18, token: "0xf8Fb3713D459D7C1018BD0A49D19b4C44290EBE5" },
} as const;
export type CapitalChain = keyof typeof CAPITAL_ASSETS;
const CAPITAL_CHAINS = Object.keys(CAPITAL_ASSETS) as CapitalChain[];

export function swarmFeed(o: { contracts: string[]; mpc: string; io: ChainIo; stateFile?: string; now?: () => number; log?: (m: string) => void }) {
  const now = o.now ?? Date.now;
  const log = o.log ?? (() => {});
  const st: ReportState = loadState(o.stateFile);
  const homes: Record<string, string> = (st as any).homes ?? {};
  const roles = new Map<string, { at: number; stewards: Set<string>; removed: Set<string> }>();
  const keys = new Map<string, { at: number; ok: boolean }>();
  const capital = new Map<string, { at: number; rows: StewardEntry["capital"] }>();
  // hash to the chain it was found on ("" = on neither of its move's chains); fixed once found
  const hashChain = new Map<string, string>();
  let saveTimer: ReturnType<typeof setTimeout> | null = null;

  async function rolesOf(contract: string, maxAgeMs = ROLES_MS) {
    const c = roles.get(contract);
    if (c && now() - c.at < maxAgeMs) return c;
    const [, , stewards] = (await o.io.view(contract, "get_roles", {})) as [string, string[], string[]];
    const removed = ((await o.io.view(contract, "get_removed_stewards", {}).catch(() => [])) as string[]) ?? [];
    const v = { at: now(), stewards: new Set(stewards), removed: new Set(removed) };
    roles.set(contract, v);
    return v;
  }
  async function keyOk(account: string, publicKey: string) {
    const k = `${account}:${publicKey}`;
    const c = keys.get(k);
    if (c && now() - c.at < KEY_MS) return c.ok;
    const ok = await o.io.hasKey(account, publicKey);
    keys.set(k, { at: now(), ok });
    if (keys.size > 2000) keys.delete(keys.keys().next().value!);
    return ok;
  }
  function save() {
    if (!o.stateFile || saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      try {
        writeFileSync(`${o.stateFile}.tmp`, JSON.stringify({ ...st, homes }));
        renameSync(`${o.stateFile}.tmp`, o.stateFile!);
      } catch (e) {
        log(`swarm state not saved: ${(e as Error).message}`);
      }
    }, 2_000);
  }

  /** POST /swarm/report: the HTTP status and body to answer with. */
  async function report(body: string): Promise<{ status: number; body: object }> {
    const v = checkReport(body, st, now());
    if (!v.ok) {
      st.dropped++;
      return { status: v.status, body: { error: v.error } };
    }
    const r = v.report;
    if (!o.contracts.includes(r.contract)) return { status: 400, body: { error: `this feed follows ${o.contracts.join(", ")}` } };
    try {
      let ro = await rolesOf(r.contract);
      // a steward that just registered: re-read the roles, at most once per 30 s per contract
      if (!ro.stewards.has(r.account)) ro = await rolesOf(r.contract, ROLES_FRESH_MS);
      if (!ro.stewards.has(r.account)) return { status: 403, body: { error: `${r.account} is not a registered steward of ${r.contract}` } };
      if (ro.removed.has(r.account)) return { status: 403, body: { error: `${r.account} was removed by the contract owner` } };
      if (!(await keyOk(r.account, r.publicKey))) {
        st.dropped++;
        return { status: 403, body: { error: "that key is not an access key of the account" } };
      }
    } catch (e) {
      // the chain can't be checked right now: refuse rather than trust the report
      return { status: 503, body: { error: `can't check the chain right now: ${(e as Error).message.split("\n")[0].slice(0, 80)}` } };
    }
    acceptReport(st, r, now());
    save();
    return { status: 200, body: { ok: true, nextInS: REPORT.everyMs / 1000 } };
  }

  async function homeOf(account: string): Promise<string | null> {
    if (homes[account]) return homes[account];
    try {
      const key = (await o.io.view(o.mpc, "derived_public_key", { path: HOME_PATH, predecessor: account, domain_id: 0 })) as string;
      homes[account] = addressFromDerivedKey(key);
      save();
      return homes[account];
    } catch {
      return null;
    }
  }

  /** The wallet a Stead steward's latest report names, if any. */
  function walletOf(account: string): string | null {
    if (tagOf(account) !== "STEAD") return null;
    const rs = Object.values(st.last).filter((x) => x.report.account === account && x.report.wallet).sort((a, b) => b.receivedAt - a.receivedAt);
    return rs[0]?.report.wallet ?? null;
  }

  /** Find, on chain, where each EVM hash of the reported moves is: the destination first, then the source.
   *  At most 20 lookups a call; a hash found is never looked up again. */
  async function refreshMoveHashes(): Promise<void> {
    if (!o.io.txFound) return;
    let budget = 20;
    for (const { report } of Object.values(st.last)) {
      for (const m of report.moves ?? []) {
        const to = m.to.split(":")[0], from = m.from.split(":")[0];
        for (const h of [m.dep, ...(m.del ?? [])]) {
          if (!h || !h.startsWith("0x") || hashChain.has(h) || budget <= 0) continue;
          for (const ch of [to, from]) {
            if (!(ch in CAPITAL_ASSETS) || budget-- <= 0) continue;
            const yes = await o.io.txFound(ch as CapitalChain, h).catch(() => null);
            if (yes === null) break; // unreadable now: try again next time
            if (yes) {
              hashChain.set(h, ch);
              break;
            }
            if (ch === from) hashChain.set(h, "");
          }
        }
      }
    }
  }

  /** Re-read every registered steward's home balances when due (call from a loop; one steward at a time). */
  async function refreshCapital(): Promise<void> {
    await refreshMoveHashes().catch(() => {});
    const all = new Set<string>();
    for (const c of o.contracts) for (const s of (await rolesOf(c).catch(() => null))?.stewards ?? []) all.add(s);
    for (const account of [...all].slice(0, MAX_STEWARDS)) {
      const prev = capital.get(account);
      if (prev && now() - prev.at < CAPITAL_MS) continue;
      // its NEAR home, plus, for a Stead steward that also signs with its own EVM key (one account can run
      // both ways, on different contracts), the wallet its report names: both read on chain and added up.
      // Anyone else's wallet claim is ignored (a report can't point the board at someone else's money).
      const addrs = [...new Set([await homeOf(account), walletOf(account)].filter((x): x is string => !!x).map((x) => x.toLowerCase()))];
      if (!addrs.length) continue;
      const rows: StewardEntry["capital"] = [];
      for (const chain of CAPITAL_CHAINS) {
        try {
          let eth = 0n, units = 0n;
          for (const a of addrs) {
            const b = await o.io.balances(chain, a as Address);
            eth += b.eth;
            units += b.units;
          }
          rows.push({ chain, eth: eth.toString(), asset: CAPITAL_ASSETS[chain].asset, units: units.toString(), decimals: CAPITAL_ASSETS[chain].decimals });
        } catch {
          // unreadable now: keep the last good reading for this chain
          const old = prev?.rows.find((x) => x.chain === chain);
          if (old) rows.push(old);
        }
      }
      capital.set(account, { at: now(), rows });
    }
  }

  /** GET /stewards.json */
  async function list(): Promise<object> {
    const byAccount = new Map<string, StewardEntry>();
    // a steward on several contracts reports from each; only some of those runs move money between
    // chains, so its moves come from its newest report that carries any, whichever report is shown
    const moves = new Map<string, { at: number; moves: NonNullable<Report["moves"]> }>();
    for (const c of o.contracts) {
      const ro = await rolesOf(c).catch(() => null);
      for (const account of ro?.stewards ?? []) {
        const e = byAccount.get(account) ?? { account, tag: tagOf(account), contracts: [], removed: false, liveness: "no reports" as Liveness, lastReportAtMs: null, report: null, home: homes[account] ?? null, wallet: walletOf(account), capital: capital.get(account)?.rows ?? [], capitalAtMs: capital.get(account)?.at ?? null, hashChains: {} };
        e.contracts.push(c);
        if (ro!.removed.has(account)) e.removed = true;
        const live = livenessOf(st, c, account, now());
        const last = st.last[`${c}:${account}`];
        if (last && (!e.lastReportAtMs || last.receivedAt > e.lastReportAtMs)) {
          e.lastReportAtMs = last.receivedAt;
          e.report = last.report;
          e.liveness = live;
        }
        const mv = last?.report.moves;
        if (last && mv?.length && last.receivedAt > (moves.get(account)?.at ?? -1)) moves.set(account, { at: last.receivedAt, moves: mv });
        byAccount.set(account, e);
      }
    }
    for (const e of byAccount.values()) {
      const m = moves.get(e.account);
      if (m && e.report && !e.report.moves?.length) e.report = { ...e.report, moves: m.moves };
      for (const mv of e.report?.moves ?? []) for (const h of [mv.dep, ...(mv.del ?? [])]) if (h && hashChain.get(h)) e.hashChains[h] = hashChain.get(h)!;
    }
    const order = { STEAD: 0, SWARM: 1, OUTSIDE: 2 } as const;
    const stewards = [...byAccount.values()].slice(0, MAX_STEWARDS).sort((a, b) => order[a.tag] - order[b.tag] || a.account.localeCompare(b.account));
    return { version: 1, generated: new Date(now()).toISOString(), contracts: o.contracts, silentAfterS: REPORT.silentAfterMs / 1000, dropped: st.dropped, stewards };
  }

  return { report, list, refreshCapital, state: st };
}

function loadState(file?: string): ReportState {
  if (!file || !existsSync(file)) return freshReports();
  try {
    const j = JSON.parse(readFileSync(file, "utf8"));
    return { last: j.last ?? {}, dropped: j.dropped ?? 0, homes: j.homes ?? {} } as ReportState;
  } catch {
    return freshReports();
  }
}

/** The real chain I/O: NEAR views and access keys through the feed's reader, EVM balances on public RPCs. */
export function chainIo(rd: { view: (c: string, m: string, a: object) => Promise<any>; rpc: (method: string, params: unknown, list?: string[], tries?: number) => Promise<any>; nodes: { current: string[] } }): ChainIo {
  const clients = new Map<string, ReturnType<typeof createPublicClient>>();
  const erc20 = parseAbi(["function balanceOf(address) view returns (uint256)"]);
  return {
    view: rd.view,
    async hasKey(account, publicKey) {
      try {
        const r = await rd.rpc("query", { request_type: "view_access_key", finality: "final", account_id: account, public_key: publicKey }, rd.nodes.current, 2);
        return !!r && (r.permission !== undefined || r.nonce !== undefined) && !r.error;
      } catch (e) {
        if (/does not exist|UNKNOWN_ACCESS_KEY|UNKNOWN_ACCOUNT|doesn't exist/i.test(String((e as Error).message))) return false;
        throw e;
      }
    },
    async balances(chain, address) {
      let c = clients.get(chain);
      if (!c) {
        const info = chainByKey(chain)!;
        c = createPublicClient({ transport: http(info.rpcs[0], { timeout: 8_000 }) });
        clients.set(chain, c);
      }
      const [eth, units] = await Promise.all([c.getBalance({ address }), c.readContract({ address: CAPITAL_ASSETS[chain].token, abi: erc20, functionName: "balanceOf", args: [address] }) as Promise<bigint>]);
      return { eth, units };
    },
    async txFound(chain, hash) {
      let c = clients.get(chain);
      if (!c) {
        c = createPublicClient({ transport: http(chainByKey(chain)!.rpcs[0], { timeout: 8_000 }) });
        clients.set(chain, c);
      }
      const t = await c.getTransaction({ hash: hash as `0x${string}` }).catch((e) => (/not be found|not found/i.test(String((e as Error).message)) ? null : Promise.reject(e)));
      return !!t;
    },
  };
}
