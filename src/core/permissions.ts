import { UINT128_MAX } from "./units";

export interface AutoSpendEntry {
  id?: string;
  ts: number; // epoch ms
  amountRaw: string; // positive integer string
}

export interface OriginPermission {
  origin: string;
  connectedAt: number; // epoch ms
  /** Max amount (raw) allowed for a single auto-approved payment. "0" = always prompt. */
  autoApproveMaxRaw: string;
  /** Max total auto-approved spend (raw) allowed within a rolling 24h window. "0" = always prompt. */
  dailyBudgetRaw: string;
  recentAutoSpends: AutoSpendEntry[];
}

export const ROLLING_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Anyone on the network path can put their own script into a plain http:// page, so such a page must
 * never pay without asking. Pages served from this machine are exempt.
 */
export function isAutoApproveOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    if (url.protocol === "https:") return true;
    return (
      url.protocol === "http:" &&
      (url.hostname === "localhost" ||
        url.hostname.endsWith(".localhost") ||
        url.hostname === "[::1]" ||
        /^127\.\d+\.\d+\.\d+$/.test(url.hostname))
    );
  } catch {
    return false;
  }
}

export function createDefaultOriginPermission(
  origin: string,
  nowMs = Date.now()
): OriginPermission {
  return {
    origin,
    connectedAt: nowMs,
    autoApproveMaxRaw: "0",
    dailyBudgetRaw: "0",
    recentAutoSpends: [],
  };
}

export function validateOriginBudgets(
  autoApproveMaxRaw: string,
  dailyBudgetRaw: string
): { ok: true } | { ok: false; error: string } {
  if (
    typeof autoApproveMaxRaw !== "string" ||
    !/^\d+$/.test(autoApproveMaxRaw) ||
    autoApproveMaxRaw.length > 40 ||
    typeof dailyBudgetRaw !== "string" ||
    !/^\d+$/.test(dailyBudgetRaw) ||
    dailyBudgetRaw.length > 40
  ) {
    return {
      ok: false,
      error: "Budget values must be non-negative raw integers",
    };
  }

  const perTx = BigInt(autoApproveMaxRaw);
  const daily = BigInt(dailyBudgetRaw);
  if (perTx > UINT128_MAX || daily > UINT128_MAX) {
    return {
      ok: false,
      error: "Budget values exceed Nano uint128 max",
    };
  }
  if (perTx > 0n && daily < perTx) {
    return {
      ok: false,
      error: "Daily 24h cap must be greater than or equal to the per-payment cap",
    };
  }
  return { ok: true };
}

export function pruneAutoSpends(
  spends: AutoSpendEntry[],
  nowMs = Date.now()
): AutoSpendEntry[] {
  const cutoff = nowMs - ROLLING_WINDOW_MS;
  return spends.filter((s) => s.ts >= cutoff && s.ts <= nowMs + 60_000);
}

export function getDailySpentRaw(
  permission: OriginPermission,
  nowMs = Date.now()
): bigint {
  const pruned = pruneAutoSpends(permission.recentAutoSpends, nowMs);
  let total = 0n;
  for (const entry of pruned) {
    try {
      const val = BigInt(entry.amountRaw);
      if (val > 0n) total += val;
    } catch {
      // Skip corrupted entries safely
    }
  }
  return total;
}

export interface AutoApproveCheck {
  allowed: boolean;
  reason?:
    | "ZERO_AMOUNT"
    | "AUTO_APPROVE_DISABLED"
    | "EXCEEDS_PER_TX_LIMIT"
    | "EXCEEDS_DAILY_BUDGET"
    | "INSECURE_ORIGIN";
  dailySpentRaw: bigint;
  remainingDailyRaw: bigint;
}

export function canAutoApprove(
  permission: OriginPermission | undefined,
  amountRaw: bigint,
  nowMs = Date.now()
): AutoApproveCheck {
  if (amountRaw <= 0n) {
    return {
      allowed: false,
      reason: "ZERO_AMOUNT",
      dailySpentRaw: 0n,
      remainingDailyRaw: 0n,
    };
  }
  if (!permission) {
    return {
      allowed: false,
      reason: "AUTO_APPROVE_DISABLED",
      dailySpentRaw: 0n,
      remainingDailyRaw: 0n,
    };
  }

  if (!isAutoApproveOrigin(permission.origin)) {
    return {
      allowed: false,
      reason: "INSECURE_ORIGIN",
      dailySpentRaw: 0n,
      remainingDailyRaw: 0n,
    };
  }

  let maxPerTx = 0n;
  let dailyBudget = 0n;
  try {
    maxPerTx = BigInt(permission.autoApproveMaxRaw);
    dailyBudget = BigInt(permission.dailyBudgetRaw);
  } catch {
    return {
      allowed: false,
      reason: "AUTO_APPROVE_DISABLED",
      dailySpentRaw: 0n,
      remainingDailyRaw: 0n,
    };
  }

  const dailySpentRaw = getDailySpentRaw(permission, nowMs);
  const remainingDailyRaw =
    dailyBudget > dailySpentRaw ? dailyBudget - dailySpentRaw : 0n;

  if (maxPerTx <= 0n || dailyBudget <= 0n) {
    return {
      allowed: false,
      reason: "AUTO_APPROVE_DISABLED",
      dailySpentRaw,
      remainingDailyRaw,
    };
  }

  if (amountRaw > maxPerTx) {
    return {
      allowed: false,
      reason: "EXCEEDS_PER_TX_LIMIT",
      dailySpentRaw,
      remainingDailyRaw,
    };
  }

  if (dailySpentRaw + amountRaw > dailyBudget) {
    return {
      allowed: false,
      reason: "EXCEEDS_DAILY_BUDGET",
      dailySpentRaw,
      remainingDailyRaw,
    };
  }

  return {
    allowed: true,
    dailySpentRaw,
    remainingDailyRaw: remainingDailyRaw - amountRaw,
  };
}

export function recordAutoSpend(
  permission: OriginPermission,
  amountRaw: bigint,
  nowMs = Date.now()
): OriginPermission {
  const pruned = pruneAutoSpends(permission.recentAutoSpends, nowMs);
  pruned.push({ ts: nowMs, amountRaw: amountRaw.toString() });
  return {
    ...permission,
    recentAutoSpends: pruned,
  };
}

export function reserveAutoSpend(
  permission: OriginPermission,
  amountRaw: bigint,
  nowMs = Date.now()
): { permission: OriginPermission; reservationId: string } {
  const reservationId = crypto.randomUUID();
  const pruned = pruneAutoSpends(permission.recentAutoSpends, nowMs);
  pruned.push({
    id: reservationId,
    ts: nowMs,
    amountRaw: amountRaw.toString(),
  });
  return {
    reservationId,
    permission: {
      ...permission,
      recentAutoSpends: pruned,
    },
  };
}

export function rollbackAutoSpend(
  permission: OriginPermission,
  reservationId: string
): OriginPermission {
  return {
    ...permission,
    recentAutoSpends: permission.recentAutoSpends.filter(
      (entry) => entry.id !== reservationId
    ),
  };
}
