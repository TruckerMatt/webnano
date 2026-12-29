import { work_generate, work_validate } from "nano-pow";
import type { BlockSubtype } from "./rpc";

const SEND_DIFFICULTY = 0xfffffff800000000n;
const RECEIVE_DIFFICULTY = 0xfffffe0000000000n;
const WORK_HEX_RE = /^[0-9a-fA-F]{16}$/;
const MAX_CACHE_ENTRIES = 16;

const workCache = new Map<string, string>();
const inFlight = new Map<string, Promise<string>>();

function cacheKey(hash: string, subtype: BlockSubtype): string {
  return `${hash.toUpperCase()}:${subtype === "send" ? "send" : "receive"}`;
}

export function clearWorkCache(): void {
  workCache.clear();
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem("NanoPowCache");
    }
  } catch {
    // Ignore storage access errors (e.g. non-DOM or restricted contexts)
  }
}

export function getCachedWork(
  hash: string,
  subtype: BlockSubtype
): string | null {
  return workCache.get(cacheKey(hash, subtype)) ?? null;
}

export async function generateLocalWork(
  hash: string,
  subtype: BlockSubtype
): Promise<string> {
  const normalizedHash = hash.toUpperCase();
  const key = cacheKey(normalizedHash, subtype);

  const cached = workCache.get(key);
  if (cached) {
    return cached;
  }

  const existing = inFlight.get(key);
  if (existing) {
    return existing;
  }

  const difficulty = subtype === "send" ? SEND_DIFFICULTY : RECEIVE_DIFFICULTY;
  const task = (async () => {
    const result = await work_generate(normalizedHash, { difficulty });
    if ("error" in result) {
      throw new Error(result.error || "Local Proof-of-Work generation failed");
    }
    if (!WORK_HEX_RE.test(result.work)) {
      throw new Error("Local Proof-of-Work returned invalid nonce");
    }
    const work = result.work.toUpperCase();

    // nano-pow WASM backend can swallow errors and return 0000000000000000;
    // always validate nonce against target difficulty before caching or returning.
    const check = await work_validate(work, normalizedHash, { difficulty });
    if ("error" in check || check.valid !== "1") {
      throw new Error("Local Proof-of-Work validation failed");
    }

    if (workCache.size >= MAX_CACHE_ENTRIES) {
      const oldest = workCache.keys().next().value;
      if (oldest !== undefined) workCache.delete(oldest);
    }
    workCache.set(key, work);
    return work;
  })();

  inFlight.set(key, task);
  try {
    return await task;
  } finally {
    inFlight.delete(key);
  }
}

export async function precomputeWork(
  hash: string,
  subtype: BlockSubtype
): Promise<string | null> {
  try {
    return await generateLocalWork(hash, subtype);
  } catch {
    return null;
  }
}
