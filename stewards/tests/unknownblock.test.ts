// An old block: our own nodes keep no history and answer UNKNOWN_BLOCK; the archive node after them
// must still be asked.
import { describe, it, expect, vi, afterEach } from "vitest";
import { reader } from "../src/chainread.js";

afterEach(() => vi.unstubAllGlobals());
const answer = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

describe("UNKNOWN_BLOCK from a node without history", () => {
  it("the archive node after two own nodes still answers", async () => {
    const asked: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      asked.push(url);
      if (url.includes("archive")) return answer({ result: { header: { height: 7 } } });
      return answer({ error: { cause: { name: "UNKNOWN_BLOCK" } } });
    }));
    const rd = reader("t", { archival: ["https://own-1.test", "https://own-2.test"] });
    rd.nodes.archival.splice(2, rd.nodes.archival.length, "https://archive.test");
    expect((await rd.rpc("block", { block_id: 1 }, rd.nodes.archival)).header.height).toBe(7);
    expect(asked).toEqual(["https://own-1.test", "https://own-2.test", "https://archive.test"]);
  });
  it("a block no node has fails once every node has said so, without looping", async () => {
    const f = vi.fn(async () => answer({ error: { cause: { name: "UNKNOWN_BLOCK" } } }));
    vi.stubGlobal("fetch", f);
    const rd = reader("t");
    const list = ["https://a.test", "https://b.test", "https://c.test"];
    await expect(rd.rpc("block", { block_id: 1 }, list, 10)).rejects.toThrow("UNKNOWN_BLOCK");
    expect(f).toHaveBeenCalledTimes(3);
  });
  it("a block named by its hash is retried past nodes that lack it (an archive answering unevenly)", async () => {
    let n = 0;
    vi.stubGlobal("fetch", vi.fn(async () => (++n < 4 ? answer({ error: { cause: { name: "UNKNOWN_BLOCK" } } }) : answer({ result: { header: { height: 9 } } }))));
    const rd = reader("t");
    const b = await rd.rpc("block", { block_id: "36oWBs2x38orDxuA8VbVGgqDctJH5gUdjttbLp8wpkr9" }, ["https://only-archive.test"], 6);
    expect(b.header.height).toBe(9);
  }, 30_000);
});
