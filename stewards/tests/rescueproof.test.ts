import { describe, it, expect } from "vitest";
import { rescueProofEvery, healthMoved, RESCUE_PROOF_BUSY_MS, CLAIM_QUIET_PROOF_MS, WINDOW_END_SOON_NS } from "../src/cadence.js";

const NOW = 10n ** 18n;
const quiet = { states: ["open"], deadlinesNs: [NOW + 3600n * 10n ** 9n], nowNs: NOW, paymentSeen: false, moving: false };

describe("verified readings while a rescue is open", () => {
  it("every 30 s while an auction, a top-up or a settlement runs", () => {
    for (const s of ["auction", "top_up_pending", "settling"]) expect(rescueProofEvery({ ...quiet, states: [s] })).toBe(RESCUE_PROOF_BUSY_MS);
  });
  it("every 10 minutes while a claim just waits out its buy-back window", () => {
    expect(rescueProofEvery(quiet)).toBe(CLAIM_QUIET_PROOF_MS);
  });
  it("every 30 s once a buy-back payment may have arrived, so it commits quickly", () => {
    expect(rescueProofEvery({ ...quiet, paymentSeen: true })).toBe(RESCUE_PROOF_BUSY_MS);
  });
  it("every 30 s while prices move (early settlement or liquidation can come)", () => {
    expect(rescueProofEvery({ ...quiet, moving: true })).toBe(RESCUE_PROOF_BUSY_MS);
  });
  it("every 30 s in the last 5 minutes of the window and after it (settlement needs a fresh reading)", () => {
    expect(rescueProofEvery({ ...quiet, deadlinesNs: [NOW + WINDOW_END_SOON_NS] })).toBe(RESCUE_PROOF_BUSY_MS);
    expect(rescueProofEvery({ ...quiet, deadlinesNs: [NOW - 1n] })).toBe(RESCUE_PROOF_BUSY_MS);
    expect(rescueProofEvery({ ...quiet, deadlinesNs: [NOW + WINDOW_END_SOON_NS + 1n] })).toBe(CLAIM_QUIET_PROOF_MS);
  });
  it("counts a 0.5 % move of the plain health from the last proof as moving", () => {
    const W = 10n ** 18n;
    expect(healthMoved(W, undefined)).toBe(true);
    expect(healthMoved((W * 1005n) / 1000n, W)).toBe(true);
    expect(healthMoved((W * 995n) / 1000n, W)).toBe(true);
    expect(healthMoved((W * 1004n) / 1000n, W)).toBe(false);
  });
});
