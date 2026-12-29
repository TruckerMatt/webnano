import {
  isValidNanoAddress,
  normalizeNanoAddress,
  parseSendAmountRaw,
} from "./units";

export interface ParsedNanoPaymentRequest {
  to: string;
  amountRaw?: string;
  memo?: string;
  origin?: string;
  reqId?: string;
  isPayRequest?: boolean;
}

const REQ_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const NANO_SCHEME_RE = /^(?:nano|xrb):(?:\/\/)?([^?]+)(?:\?(.*))?$/i;

function normalizeAllowedOrigin(originStr: string): string | null {
  try {
    const parsed = new URL(originStr);
    if (parsed.protocol === "https:") return parsed.origin;
    if (
      parsed.protocol === "http:" &&
      (parsed.hostname === "localhost" ||
        parsed.hostname === "127.0.0.1" ||
        parsed.hostname === "[::1]")
    ) {
      return parsed.origin;
    }
    return null;
  } catch {
    return null;
  }
}

export function parseWebPayQuery(
  search: string
): ParsedNanoPaymentRequest | null {
  if (!search) return null;
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  if (params.get("action") !== "pay") return null;

  const toRaw = params.get("to") ?? "";
  if (!isValidNanoAddress(toRaw)) return null;
  const to = normalizeNanoAddress(toRaw);

  let amountRaw: string | undefined;
  const paramAmountRaw = params.get("amountRaw");
  const paramAmountXno = params.get("amountXno");
  if (paramAmountRaw !== null && paramAmountRaw.trim() !== "") {
    try {
      amountRaw = parseSendAmountRaw({ amountRaw: paramAmountRaw }).toString();
    } catch {
      return null;
    }
  } else if (paramAmountXno !== null && paramAmountXno.trim() !== "") {
    try {
      amountRaw = parseSendAmountRaw({ amountXno: paramAmountXno }).toString();
    } catch {
      return null;
    }
  }

  let origin: string | undefined;
  const rawOrigin = params.get("origin");
  if (rawOrigin) {
    const valid = normalizeAllowedOrigin(rawOrigin);
    if (!valid) return null;
    origin = valid;
  }

  let reqId: string | undefined;
  const rawReqId = params.get("reqId");
  if (rawReqId) {
    if (!REQ_ID_RE.test(rawReqId)) return null;
    reqId = rawReqId;
  }

  const rawMemo = params.get("memo") ?? params.get("label") ?? params.get("message");
  const memo = rawMemo ? rawMemo.trim().slice(0, 140) || undefined : undefined;

  return {
    to,
    amountRaw,
    memo,
    origin,
    reqId,
    isPayRequest: true,
  };
}

export function parseNanoPaymentInput(
  input: string
): ParsedNanoPaymentRequest | null {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  if (!trimmed) return null;

  // 1. Plain Nano address
  if (isValidNanoAddress(trimmed)) {
    return { to: normalizeNanoAddress(trimmed) };
  }

  // 2. WebNano web pay URL (https://.../?action=pay&to=...&amountRaw=...)
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      return parseWebPayQuery(parsed.search);
    } catch {
      return null;
    }
  }

  // 3. nano: / nano:// / xrb: URI scheme (preserves full 30-decimal raw integer)
  const match = NANO_SCHEME_RE.exec(trimmed);
  if (!match) return null;

  const addressPart = match[1].trim();
  if (!isValidNanoAddress(addressPart)) return null;

  const to = normalizeNanoAddress(addressPart);
  const queryPart = match[2] ?? "";
  if (!queryPart) return { to };

  const params = new URLSearchParams(queryPart);
  let amountRaw: string | undefined;
  const rawAmt = params.get("amount");
  if (rawAmt !== null && rawAmt.trim() !== "") {
    try {
      amountRaw = parseSendAmountRaw({ amountRaw: rawAmt }).toString();
    } catch {
      return null;
    }
  }

  const rawMemo = params.get("message") ?? params.get("label");
  const memo = rawMemo ? rawMemo.trim().slice(0, 140) || undefined : undefined;

  return { to, amountRaw, memo };
}
