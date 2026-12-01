// Transaction lists come from FastNEAR (free) with NearBlocks only as the fallback; a transaction's
// details are read once.
import { describe, it, expect } from "vitest";
import { contractTxs, recentTxs, type Reader } from "../src/chainread.js";

type Call = { url: string; body?: any };
function fake(opts: { fastFails?: boolean; pages: any[][] }) {
  const calls: Call[] = [];
  const all = opts.pages.flat();
  const rd = {
    fastnearTx: "https://fast.test/v0",
    nearblocks: "https://nb.test/v3",
    post: async (url: string, body: any) => {
      calls.push({ url, body });
      if (opts.fastFails) throw new Error("fast.test: HTTP 503");
      if (url.endsWith("/account")) {
        const i = body.resume_token ? Number(body.resume_token) : 0;
        return { account_txs: opts.pages[i], ...(i + 1 < opts.pages.length ? { resume_token: String(i + 1) } : {}) };
      }
      return { transactions: body.tx_hashes.map((h: string) => ({ transaction: { hash: h, signer_id: all.find((t) => t.transaction_hash === h).signer, actions: [{ FunctionCall: { method_name: all.find((t) => t.transaction_hash === h).method } }] } })) };
    },
    get: async (url: string) => {
      calls.push({ url });
      return { data: [{ transaction_hash: "nb1", signer_account_id: "keeper.near", block_timestamp: "500", actions: [{ method: "report" }], outcomes: { status: true } }] };
    },
  } as unknown as Reader;
  return { rd, calls };
}
const tx = (h: string, ts: number, ok = true, signer = "s.testnet", method = "bid") => ({ transaction_hash: h, tx_block_timestamp: String(ts), is_success: ok, signer, method });

describe("transaction lists from FastNEAR", () => {
  it("the newest transactions come from FastNEAR, with signer and method, and NearBlocks is not called", async () => {
    const { rd, calls } = fake({ pages: [[tx("a", 30, true, "deep.testnet", "bid"), tx("b", 20, false)]] });
    const rows = await recentTxs(rd, "c.testnet", 25);
    expect(rows).toEqual([{ tx: "a", signer: "deep.testnet", tsNs: "30", method: "bid", ok: true }, { tx: "b", signer: "s.testnet", tsNs: "20", method: "bid", ok: false }]);
    expect(calls.some((c) => c.url.startsWith("https://nb.test"))).toBe(false);
  });
  it("a transaction's details are read once, however often the list is read", async () => {
    const { rd, calls } = fake({ pages: [[tx("once1", 30), tx("once2", 20)]] });
    await recentTxs(rd, "c.testnet", 25);
    await recentTxs(rd, "c.testnet", 25);
    expect(calls.filter((c) => c.url.endsWith("/transactions"))).toHaveLength(1);
  });
  it("FastNEAR failing falls back to NearBlocks", async () => {
    const { rd, calls } = fake({ fastFails: true, pages: [[]] });
    expect((await recentTxs(rd, "c.testnet", 25))[0].tx).toBe("nb1");
    expect(calls.some((c) => c.url.startsWith("https://nb.test"))).toBe(true);
  });
  it("a window walks pages back to its start, keeps successful ones inside it, oldest first", async () => {
    const { rd } = fake({ pages: [[tx("w9", 900), tx("w8", 800), tx("w7", 700, false)], [tx("w6", 600), tx("w5", 500, true, "deep.testnet"), tx("w4", 400)]] });
    const rows = await contractTxs(rd, "c.testnet", 450n, 850n);
    expect(rows.map((r) => r.tx)).toEqual(["w5", "w6", "w8"]);
    expect((await contractTxs(rd, "c.testnet", 450n, 850n, "deep.testnet")).map((r) => r.tx)).toEqual(["w5"]);
  });
  it("an old window starts near its end and fetches details only for transactions inside it", async () => {
    const { rd, calls } = fake({ pages: [[tx("o9", 900), tx("o8", 800)], [tx("o5", 500), tx("o4", 400)]] });
    (rd as any).rpc = async () => ({ header: { height: 1_000_000 } });
    (rd as any).nodes = { current: ["https://n.test"], archival: [] };
    const rows = await contractTxs(rd, "c.testnet", 450n, 850n);
    expect(rows.map((r) => r.tx)).toEqual(["o5", "o8"]);
    const first = calls.find((c) => c.url.endsWith("/account"))!;
    expect(first.body.to_tx_block_height).toBeLessThan(1_000_000);
    const detailed = calls.filter((c) => c.url.endsWith("/transactions")).flatMap((c) => c.body.tx_hashes);
    expect(detailed.sort()).toEqual(["o5", "o8"]);
  });
});
