import { describe, it, expect } from "vitest";
import { withTimeout, withRetry } from "../src/near.js";

describe("a NEAR view that never answers can't freeze a bot", () => {
  it("fails after the limit with a network error the retry understands", async () => {
    const never = new Promise<string>(() => {});
    await expect(withTimeout(never, 50)).rejects.toThrow(/ETIMEDOUT/);
  });
  it("passes a prompt answer through unchanged", async () => {
    await expect(withTimeout(Promise.resolve("ok"), 50)).resolves.toBe("ok");
  });
  it("a timed-out view is retried, and an answer on the next try is used", async () => {
    let n = 0;
    const r = await withRetry(() => withTimeout(n++ === 0 ? new Promise<string>(() => {}) : Promise.resolve("second"), 50), 3, true);
    expect(r).toBe("second");
    expect(n).toBe(2);
  });
});
