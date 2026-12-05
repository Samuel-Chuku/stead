// The feed's Stewards board: which reports it keeps (on-chain checks), what the board shows, and that
// capital always comes from the chain. Offline: the chain is a fake.
import { describe, expect, it } from "vitest";
import { KeyPair } from "near-api-js";
import { signReport, type Report } from "../src/swarm.js";
import { swarmFeed, type ChainIo } from "../src/swarmfeed.js";

const C = "multi.steadfi.testnet";
const ALICE = "alice-patient.swarm.steadfi.testnet";
const key = KeyPair.fromRandom("ed25519");
const T0 = 1_800_000_000_000;
/** Where the fake chains hold each move hash. */
const TX_ON: Record<string, string> = {};

function setup(over: Partial<{ stewards: string[]; removed: string[]; keyOk: boolean; down: boolean; contracts: string[] }> = {}) {
  let t = T0;
  const calls = { roles: 0, keys: 0, read: [] as string[] };
  const o = { stewards: [ALICE, "patient.steadfi.testnet", "someone.testnet"], removed: [] as string[], keyOk: true, down: false, ...over };
  const io: ChainIo = {
    async view(_c, m) {
      if (o.down) throw new Error("rpc down");
      if (m === "get_roles") {
        calls.roles++;
        return ["steadfi.testnet", ["reporter.steadfi.testnet"], o.stewards];
      }
      if (m === "get_removed_stewards") return o.removed;
      if (m === "derived_public_key") return "secp256k1:3tFRbMqmoa6AAALMrEFAYCEoHcqKxeW38YptwowBVV6GXMmMaGTJyvcBHgNUXALnYD9ShkDqvc8dSMm16FmQYcRY";
      throw new Error("unexpected view " + m);
    },
    async hasKey() {
      calls.keys++;
      if (o.down) throw new Error("rpc down");
      return o.keyOk;
    },
    async txFound(chain, hash) {
      return TX_ON[hash] === chain;
    },
    async balances(chain, who) {
      calls.read.push(who);
      return chain === "base-sepolia" ? { eth: 10n ** 16n, units: 0n } : chain === "arbitrum-sepolia" ? { eth: 0n, units: 2n * 10n ** 15n } : { eth: 0n, units: 5n * 10n ** 18n };
    },
  };
  const f = swarmFeed({ contracts: over.contracts ?? [C], mpc: "v1.signer-prod.testnet", io, now: () => t });
  const body = (r: Partial<Report> = {}, account = ALICE) => JSON.stringify(signReport(key.toString(), { v: 1, account, contract: C, atMs: t, version: "0.1.0", strategy: "patient", settings: { spreadBps: 150 }, markets: [0, 1], ai: "off", ...r }));
  return { f, body, calls, tick: (ms: number) => (t += ms), o };
}

describe("taking a status report", () => {
  it("keeps a signed report from a registered steward whose key is on its account", async () => {
    const { f, body } = setup();
    expect(await f.report(body())).toMatchObject({ status: 200 });
    const list: any = await f.list();
    expect(list.stewards.find((s: any) => s.account === ALICE)).toMatchObject({ tag: "SWARM", liveness: "live", report: { strategy: "patient" } });
  });
  it("an unregistered or removed steward, a foreign key, or a contract the feed doesn't follow is refused", async () => {
    expect(await setup({ stewards: [] }).f.report(setup().body())).toMatchObject({ status: 403 });
    const removed = setup({ removed: [ALICE] });
    expect(await removed.f.report(removed.body())).toMatchObject({ status: 403 });
    const foreign = setup({ keyOk: false });
    expect(await foreign.f.report(foreign.body())).toMatchObject({ status: 403 });
    const other = setup();
    expect(await other.f.report(other.body({ contract: "steadfi.testnet" }))).toMatchObject({ status: 400 });
  });
  it("a steward that registers after the roles were read is taken within 30 s, not after the 5-min cache", async () => {
    const s = setup({ stewards: [] });
    expect(await s.f.report(s.body())).toMatchObject({ status: 403 });
    s.o.stewards = [ALICE];
    s.tick(31_000);
    expect(await s.f.report(s.body())).toMatchObject({ status: 200 });
  });
  it("an unregistered account can't make the feed re-read the roles more than once per 30 s", async () => {
    const s = setup({ stewards: [] });
    for (let i = 0; i < 10; i++) await s.f.report(s.body());
    expect(s.calls.roles).toBeLessThanOrEqual(1);
  });
  it("when the chain can't be checked the report is refused, never trusted", async () => {
    const { f, body } = setup({ down: true });
    expect(await f.report(body())).toMatchObject({ status: 503 });
  });
  it("roles and keys are cached: ten reports from one steward cost one roles read and one key check", async () => {
    const s = setup();
    for (let i = 0; i < 10; i++) {
      await s.f.report(s.body());
      s.tick(61_000);
    }
    expect(s.calls.roles).toBeLessThanOrEqual(3); // re-read every 5 min
    expect(s.calls.keys).toBeLessThanOrEqual(2); // re-checked every 10 min
  });
});

describe("the board", () => {
  it("lists every registered steward, ours first; never-reported ones say so; silent after 10 min", async () => {
    const s = setup();
    await s.f.report(s.body());
    let list: any = await s.f.list();
    expect(list.stewards.map((x: any) => [x.account, x.tag, x.liveness])).toEqual([
      ["patient.steadfi.testnet", "STEAD", "no reports"],
      [ALICE, "SWARM", "live"],
      ["someone.testnet", "OUTSIDE", "no reports"],
    ]);
    s.tick(10 * 60_000 + 1);
    list = await s.f.list();
    expect(list.stewards.find((x: any) => x.account === ALICE).liveness).toBe("silent");
  });
  it("capital comes from the home's balances on chain, not from anything a report says", async () => {
    const s = setup();
    const signed = JSON.parse(s.body());
    await s.f.report(JSON.stringify({ ...signed, capital: [{ chain: "base-sepolia", eth: "999999999999999999999" }] }));
    await s.f.refreshCapital();
    const a: any = (await s.f.list() as any).stewards.find((x: any) => x.account === ALICE);
    expect(a.home).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(a.capital).toEqual([
      { chain: "base-sepolia", eth: "10000000000000000", asset: "WETH", units: "0", decimals: 18 },
      { chain: "arbitrum-sepolia", eth: "0", asset: "WETH", units: "2000000000000000", decimals: 18 },
      { chain: "sepolia", eth: "0", asset: "LINK", units: "5000000000000000000", decimals: 18 },
    ]);
    expect(a.report).not.toHaveProperty("capital");
  });
});

describe("a reported wallet", () => {
  const WALLET = "0x" + "cd".repeat(20);
  it("a Stead steward's capital adds the wallet it reports signing with to its home's", async () => {
    const s = setup({ stewards: ["hedged.steadfi.testnet"] });
    expect(await s.f.report(s.body({ wallet: WALLET }, "hedged.steadfi.testnet"))).toMatchObject({ status: 200 });
    await s.f.refreshCapital();
    const e = ((await s.f.list()) as any).stewards[0];
    expect(new Set(s.calls.read)).toEqual(new Set([WALLET, e.home.toLowerCase()]));
    expect(e.wallet).toBe(WALLET);
    // both addresses hold the fake's 0.01 ETH on Base Sepolia: added up
    expect(e.capital.find((c: any) => c.chain === "base-sepolia").eth).toBe("20000000000000000");
  });
  it("anyone else's wallet claim is ignored: their capital is read at their NEAR home", async () => {
    const s = setup({ stewards: [ALICE] });
    expect(await s.f.report(s.body({ wallet: WALLET }))).toMatchObject({ status: 200 });
    await s.f.refreshCapital();
    expect(s.calls.read.length).toBeGreaterThan(0);
    expect(s.calls.read).not.toContain(WALLET);
    expect(((await s.f.list()) as any).stewards[0].wallet).toBeNull();
  });
});

describe("moves from a steward on several contracts", () => {
  const MOVE = { at: T0, from: "base-sepolia:ETH", to: "arbitrum-sepolia:ETH", out: "5100000000000000", state: "delivered" as const, dep: "0x" + "ab".repeat(32), ms: 33382 };
  it("the board keeps its moves when a later report from another contract carries none", async () => {
    const D = "steadfi.testnet";
    const s = setup({ stewards: ["pool.steadfi.testnet"], contracts: [C, D] });
    expect(await s.f.report(s.body({ moves: [MOVE] }, "pool.steadfi.testnet"))).toMatchObject({ status: 200 });
    s.tick(5_000);
    expect(await s.f.report(s.body({ contract: D }, "pool.steadfi.testnet"))).toMatchObject({ status: 200 });
    const e = ((await s.f.list()) as any).stewards[0];
    expect(e.report.contract).toBe(D);
    expect(e.report.moves).toEqual([MOVE]);
  });
});

describe("a move's hashes, each on its own chain", () => {
  it("the delivery links to the destination and the excess a venue returned to the source chain", async () => {
    const DEL = "0x" + "a2".repeat(32), BACK = "0x" + "3a".repeat(32), DEP = "0x" + "3b".repeat(32);
    TX_ON[DEL] = "arbitrum-sepolia";
    TX_ON[BACK] = "base-sepolia";
    TX_ON[DEP] = "base-sepolia";
    const s = setup({ stewards: ["pool.steadfi.testnet"] });
    const move = { at: T0, from: "base-sepolia:ETH", to: "arbitrum-sepolia:ETH", out: "5100000000000000", state: "delivered" as const, dep: DEP, del: ["CUjuLNL6gWf9FycnkCCwj2714X6e92eocXoVzEeVAxBx", DEL, BACK], ms: 33382 };
    expect(await s.f.report(s.body({ moves: [move] }, "pool.steadfi.testnet"))).toMatchObject({ status: 200 });
    await s.f.refreshCapital();
    const e = ((await s.f.list()) as any).stewards[0];
    expect(e.hashChains).toEqual({ [DEL]: "arbitrum-sepolia", [BACK]: "base-sepolia", [DEP]: "base-sepolia" });
  });
});
