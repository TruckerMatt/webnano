import { describe, it, expect } from "vitest";
import {
  ROLLING_WINDOW_MS,
  canAutoApprove,
  createDefaultOriginPermission,
  getDailySpentRaw,
  recordAutoSpend,
} from "../src/core/permissions";
import { xnoToRaw } from "../src/core/units";

describe("per-origin auto-approve permissions", () => {
  it("denies auto-approve when limits are zero (default)", () => {
    const perm = createDefaultOriginPermission("https://example.com", 1000);
    const check = canAutoApprove(perm, xnoToRaw("0.001"), 1000);
    expect(check.allowed).toBe(false);
    expect(check.reason).toBe("AUTO_APPROVE_DISABLED");
  });

  it("enforces per-transaction threshold and rolling 24h daily budget", () => {
    const now = 1_700_000_000_000;
    let perm = {
      ...createDefaultOriginPermission("https://app.example", now),
      autoApproveMaxRaw: xnoToRaw("0.01").toString(),
      dailyBudgetRaw: xnoToRaw("0.025").toString(),
    };

    // Over per-tx limit rejected
    expect(canAutoApprove(perm, xnoToRaw("0.011"), now)).toMatchObject({
      allowed: false,
      reason: "EXCEEDS_PER_TX_LIMIT",
    });

    // 2x 0.01 XNO allowed
    expect(canAutoApprove(perm, xnoToRaw("0.01"), now).allowed).toBe(true);
    perm = recordAutoSpend(perm, xnoToRaw("0.01"), now);

    expect(canAutoApprove(perm, xnoToRaw("0.01"), now + 1000).allowed).toBe(true);
    perm = recordAutoSpend(perm, xnoToRaw("0.01"), now + 1000);

    // 3rd 0.01 XNO exceeds 0.025 daily budget
    expect(canAutoApprove(perm, xnoToRaw("0.01"), now + 2000)).toMatchObject({
      allowed: false,
      reason: "EXCEEDS_DAILY_BUDGET",
      remainingDailyRaw: xnoToRaw("0.005"),
    });

    // 0.005 XNO fits remaining daily budget
    expect(canAutoApprove(perm, xnoToRaw("0.005"), now + 2000).allowed).toBe(true);

    // After 24h window passes, budget recovers!
    const later = now + ROLLING_WINDOW_MS + 1;
    expect(getDailySpentRaw(perm, later)).toBe(xnoToRaw("0.01"));
    expect(canAutoApprove(perm, xnoToRaw("0.01"), later).allowed).toBe(true);
  });
});
