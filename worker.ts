import { DEFINITIVE_REJECTION_RE } from "./src/core/broadcast";

export interface Env {
  NANO_RPC_URL?: string;
  ASSETS: {
    fetch(request: Request): Promise<Response>;
  };
}

const DEFAULT_RPC_URLS =
  "https://rainstorm.city/api,https://app.natrium.io/api,https://rpc.nano.to";
/** Actions the wallet needs, with the only fields that are passed on. */
const ALLOWED_ACTIONS = new Map([
  ["account_info", ["account", "representative"]],
  ["account_history", ["account", "count"]],
  ["receivable", ["account", "count", "source"]],
  ["block_info", ["hash", "json_block"]],
  ["process", ["block", "json_block", "subtype"]],
]);
const MAX_RPC_BODY_BYTES = 32 * 1024;
const MAX_LIST_COUNT = 50;
const RPC_TIMEOUT_MS = 10_000;
const RPC_RATE_LIMIT_PER_MIN = 120;
const MAX_RATE_BUCKETS = 4096;
const rpcRateBuckets = new Map<string, { tokens: number; lastRefillMs: number }>();

/** One IPv6 customer usually has a whole /64, so that counts as one client. */
function rateKey(ip: string): string {
  if (!ip.includes(":")) return ip;
  const [head, tail] = ip.split("::");
  const groups = head ? head.split(":") : [];
  if (tail !== undefined) {
    const rest = tail ? tail.split(":").length : 0;
    while (groups.length + rest < 8) groups.push("0");
  }
  return groups.slice(0, 4).join(":");
}

/**
 * Best effort: the counts live in one Worker instance and are gone when it restarts. A Cloudflare
 * rate limiting rule on /rpc is the real limit (see README).
 */
function allowRpcRate(ip: string): boolean {
  const now = Date.now();
  let bucket = rpcRateBuckets.get(ip);
  if (bucket) {
    rpcRateBuckets.delete(ip);
    const elapsedMin = Math.max(0, (now - bucket.lastRefillMs) / 60_000);
    bucket.lastRefillMs = now;
    bucket.tokens = Math.min(RPC_RATE_LIMIT_PER_MIN, bucket.tokens + elapsedMin * RPC_RATE_LIMIT_PER_MIN);
  } else {
    if (rpcRateBuckets.size >= MAX_RATE_BUCKETS) {
      const oldest = rpcRateBuckets.keys().next().value;
      if (oldest !== undefined) rpcRateBuckets.delete(oldest);
    }
    bucket = { tokens: RPC_RATE_LIMIT_PER_MIN, lastRefillMs: now };
  }
  rpcRateBuckets.set(ip, bucket);
  if (bucket.tokens < 1) return false;
  bucket.tokens -= 1;
  return true;
}
const RETRIABLE_RPC_ERROR_RE =
  /rate.?limit|too many|disabled|not allowed|not supported|unavailable|timeout|timed out|overloaded|connection error|fetcherror/i;

const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Permissions-Policy": "camera=(self)",
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' https: http://localhost:* http://127.0.0.1:*; worker-src 'self' blob:; object-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'self'",
};

function withSecurityHeaders(res: Response): Response {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    headers.set(k, v);
  }
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

function isRetriableError(action: string, message: string): boolean {
  if (RETRIABLE_RPC_ERROR_RE.test(message)) return true;
  if (action === "block_info" && /block not found/i.test(message)) return true;
  return false;
}

async function handleRpcProxy(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") {
    return Response.json(
      { error: "Method not allowed" },
      { status: 405, headers: { "Cache-Control": "no-store" } }
    );
  }

  // Browsers send Origin with every POST, also same-origin ones. Other clients can forge it, which
  // is what the rate limit is for.
  const reqUrl = new URL(request.url);
  const originHeader = request.headers.get("Origin");
  if (originHeader !== reqUrl.origin) {
    return Response.json(
      { error: "Cross-origin RPC requests are not allowed" },
      { status: 403, headers: { "Cache-Control": "no-store" } }
    );
  }
  const secFetchSite = request.headers.get("Sec-Fetch-Site");
  if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
    return Response.json(
      { error: "Cross-site RPC requests are not allowed" },
      { status: 403, headers: { "Cache-Control": "no-store" } }
    );
  }
  const contentType = request.headers.get("Content-Type") ?? "";
  const mediaType = contentType.split(";", 1)[0].trim().toLowerCase();
  if (mediaType !== "application/json") {
    return Response.json(
      { error: "Content-Type must be application/json" },
      { status: 415, headers: { "Cache-Control": "no-store" } }
    );
  }

  const contentLengthHeader = request.headers.get("Content-Length");
  if (contentLengthHeader) {
    const len = Number(contentLengthHeader);
    if (Number.isFinite(len) && len > MAX_RPC_BODY_BYTES) {
      return Response.json(
        { error: "RPC request body too large" },
        { status: 413, headers: { "Cache-Control": "no-store" } }
      );
    }
  }

  let rawBody: string;
  try {
    rawBody = await request.text();
  } catch {
    return Response.json(
      { error: "Failed to read request body" },
      { status: 400, headers: { "Cache-Control": "no-store" } }
    );
  }

  if (new TextEncoder().encode(rawBody).byteLength > MAX_RPC_BODY_BYTES) {
    return Response.json(
      { error: "RPC request body too large" },
      { status: 413, headers: { "Cache-Control": "no-store" } }
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return Response.json(
      { error: "Invalid JSON body" },
      { status: 400, headers: { "Cache-Control": "no-store" } }
    );
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return Response.json(
      { error: "Request body must be a JSON object" },
      { status: 400, headers: { "Cache-Control": "no-store" } }
    );
  }

  const bodyObj = parsed as Record<string, unknown>;
  const action = bodyObj.action;
  const fields = typeof action === "string" ? ALLOWED_ACTIONS.get(action) : undefined;
  if (typeof action !== "string" || !fields) {
    return Response.json(
      { error: "RPC action not allowed" },
      { status: 403, headers: { "Cache-Control": "no-store" } }
    );
  }

  const clientIp = request.headers.get("CF-Connecting-IP") ?? "unknown";
  if (!allowRpcRate(rateKey(clientIp))) {
    return Response.json(
      { error: "Too many RPC requests" },
      { status: 429, headers: { "Cache-Control": "no-store", "Retry-After": "60" } }
    );
  }

  // Bound list query sizes to prevent upstream amplification (default to MAX_LIST_COUNT when omitted)
  if (action === "account_history" || action === "receivable") {
    if (bodyObj.count === undefined) {
      bodyObj.count = String(MAX_LIST_COUNT);
    } else {
      const countStr = String(bodyObj.count);
      if (!/^\d+$/.test(countStr)) {
        return Response.json(
          { error: "count must be a positive integer" },
          { status: 400, headers: { "Cache-Control": "no-store" } }
        );
      }
      const countNum = Number(countStr);
      if (!Number.isFinite(countNum) || countNum < 1 || countNum > MAX_LIST_COUNT) {
        return Response.json(
          { error: `count must be between 1 and ${MAX_LIST_COUNT}` },
          { status: 400, headers: { "Cache-Control": "no-store" } }
        );
      }
      bodyObj.count = String(countNum);
    }
  }
  // Never forward the client's own text: a node may read duplicate keys differently than we do.
  const forwardBody = JSON.stringify(
    Object.fromEntries(
      ["action", ...fields].filter((k) => bodyObj[k] !== undefined).map((k) => [k, bodyObj[k]])
    )
  );
  /**
   * Set once a node may have published the block without saying so. The client then must not take a
   * later node's rejection for the outcome.
   */
  let uncertain = false;

  const rpcUrls = (env.NANO_RPC_URL || DEFAULT_RPC_URLS)
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  const failed = (error: string, status: number) =>
    Response.json(action === "process" ? { error, uncertain: true } : { error }, {
      status,
      headers: { "Cache-Control": "no-store" },
    });

  let lastStatus = 502;
  let lastError = "All upstream Nano RPC endpoints failed";

  for (let i = 0; i < rpcUrls.length; i++) {
    const rpcUrl = rpcUrls[i];
    const hasFallback = i < rpcUrls.length - 1;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), RPC_TIMEOUT_MS);
    try {
      const upstream = await fetch(rpcUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: forwardBody,
        signal: controller.signal,
      });

      const text = await upstream.text();
      if (
        hasFallback &&
        (upstream.status === 401 ||
          upstream.status === 403 ||
          upstream.status === 408 ||
          upstream.status === 429 ||
          upstream.status >= 500)
      ) {
        lastStatus = upstream.status;
        lastError = `Upstream RPC returned HTTP ${upstream.status}`;
        uncertain = true;
        continue;
      }

      let check: unknown;
      try {
        check = JSON.parse(text);
        if (!check || typeof check !== "object" || Array.isArray(check)) {
          lastError = "Upstream RPC returned non-object JSON";
          uncertain = true;
          if (hasFallback) continue;
          return failed(lastError, 502);
        }
      } catch {
        lastError = "Upstream RPC returned invalid JSON";
        uncertain = true;
        if (hasFallback) continue;
        return failed(lastError, 502);
      }

      const errField = (check as { error?: unknown }).error;
      if (hasFallback && typeof errField === "string" && isRetriableError(action, errField)) {
        lastError = errField;
        uncertain = true;
        continue;
      }
      if (
        action === "process" &&
        typeof errField === "string" &&
        (uncertain || !upstream.ok || !DEFINITIVE_REJECTION_RE.test(errField))
      ) {
        return failed(errField, upstream.status);
      }

      return new Response(text, {
        status: upstream.status,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        },
      });
    } catch (err) {
      uncertain = true;
      lastError =
        err instanceof Error && err.name === "AbortError"
          ? `Upstream RPC timed out after ${RPC_TIMEOUT_MS}ms`
          : err instanceof Error
            ? err.message
            : "Upstream RPC network error";
    } finally {
      clearTimeout(timer);
    }
  }

  return failed(lastError, lastStatus === 429 ? 503 : 502);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/rpc") {
      return handleRpcProxy(request, env);
    }
    const res = await env.ASSETS.fetch(request);
    return withSecurityHeaders(res);
  },
};
