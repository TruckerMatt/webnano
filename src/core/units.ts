import { tools } from "nanocurrency-web";

export const RAW_PER_XNO = 10n ** 30n;
export const UINT128_MAX = (1n << 128n) - 1n;

const MAX_RAW_DIGITS = 40; // uint128 max is 39 digits
const MAX_XNO_LENGTH = 70; // 10 integer + 1 dot + 30 fraction + generous margin
const XNO_DECIMAL_RE = /^\d+(?:\.\d{1,30})?$/;
const UNSIGNED_INT_RE = /^\d+$/;
const BLOCK_HASH_RE = /^[0-9a-fA-F]{64}$/;

export function xnoToRaw(xno: string): bigint {
  if (typeof xno !== "string") {
    throw new Error("XNO amount must be a string");
  }
  const trimmed = xno.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_XNO_LENGTH || !XNO_DECIMAL_RE.test(trimmed)) {
    throw new Error(
      `Invalid XNO amount "${xno.slice(0, 40)}": expected non-negative decimal with up to 30 fractional digits`
    );
  }
  const [whole, frac = ""] = trimmed.split(".");
  const padded = frac.padEnd(30, "0");
  const value = BigInt(whole) * RAW_PER_XNO + BigInt(padded);
  if (value > UINT128_MAX) {
    throw new Error(`XNO amount "${trimmed}" exceeds Nano uint128 max`);
  }
  return value;
}

export function rawToXno(raw: bigint | string): string {
  let value: bigint;
  if (typeof raw === "bigint") {
    value = raw;
  } else {
    if (typeof raw !== "string") {
      throw new Error("Raw amount must be a bigint or string");
    }
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.length > MAX_RAW_DIGITS || !UNSIGNED_INT_RE.test(trimmed)) {
      throw new Error(`Invalid raw amount "${raw.slice(0, 40)}": expected non-negative integer`);
    }
    value = BigInt(trimmed);
  }
  if (value < 0n || value > UINT128_MAX) {
    throw new Error(`Raw amount out of range`);
  }
  const whole = value / RAW_PER_XNO;
  const frac = value % RAW_PER_XNO;
  if (frac === 0n) return whole.toString();
  const fracStr = frac.toString().padStart(30, "0").replace(/0+$/, "");
  return `${whole.toString()}.${fracStr}`;
}

export function formatXnoDisplay(
  raw: bigint | string,
  maxDecimals = 6
): string {
  const exact = rawToXno(raw);
  const [whole, frac] = exact.split(".");
  if (!frac) return whole;
  if (frac.length <= maxDecimals) return exact;
  const trimmed = frac.slice(0, maxDecimals).replace(/0+$/, "");
  if (!trimmed) {
    return whole === "0"
      ? `< 0.${"0".repeat(Math.max(0, maxDecimals - 1))}1`
      : whole;
  }
  return `${whole}.${trimmed}`;
}

export function normalizeNanoAddress(addr: string): string {
  const trimmed = addr.trim();
  if (trimmed.startsWith("xrb_")) {
    return `nano_${trimmed.slice(4)}`;
  }
  return trimmed;
}

export function isValidNanoAddress(addr: string): boolean {
  if (typeof addr !== "string") return false;
  const normalized = normalizeNanoAddress(addr);
  return tools.validateAddress(normalized);
}

export function isValidBlockHash(hash: string): boolean {
  return typeof hash === "string" && BLOCK_HASH_RE.test(hash);
}

export function parseSendAmountRaw(input: {
  amountRaw?: string;
  amountXno?: string;
}): bigint {
  if (input.amountRaw !== undefined) {
    if (typeof input.amountRaw !== "string") {
      throw new Error("amountRaw must be a base-10 integer string");
    }
    const trimmed = input.amountRaw.trim();
    if (trimmed.length === 0 || trimmed.length > MAX_RAW_DIGITS || !UNSIGNED_INT_RE.test(trimmed)) {
      throw new Error("amountRaw must be a valid non-negative integer string");
    }
    const raw = BigInt(trimmed);
    if (raw <= 0n || raw > UINT128_MAX) {
      throw new Error("amountRaw must be greater than zero and within uint128");
    }
    return raw;
  }
  if (input.amountXno !== undefined) {
    if (typeof input.amountXno !== "string") {
      throw new Error("amountXno must be a decimal string");
    }
    const raw = xnoToRaw(input.amountXno);
    if (raw <= 0n) {
      throw new Error("amountXno must be greater than zero");
    }
    return raw;
  }
  throw new Error("Either amountRaw or amountXno is required");
}
