export interface Env {
  NANO_RPC_URL?: string;
  ASSETS: {
    fetch(request: Request): Promise<Response>;
  };
}

const DEFAULT_RPC_URLS =
  "https://rainstorm.city/api,https://app.natrium.io/api,https://rpc.nano.to";
const ALLOWED_ACTIONS = new Set([
  "account_info",
  "account_history",
  "receivable",
  "block_info",
  "process",
  "work_generate",
]);
const MAX_RPC_BODY_BYTES = 32 * 1024;
const RPC_TIMEOUT_MS = 10_000;

const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Permissions-Policy": "camera=(self)",
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' https:; worker-src 'self' blob:; frame-ancestors 'none'; base-uri 'self'",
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

async function handleRpcProxy(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") {
    return Response.json(
      { error: "Method not allowed" },
      { status: 405, headers: { "Cache-Control": "no-store" } }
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

  const action = (parsed as { action?: unknown }).action;
  if (typeof action !== "string" || !ALLOWED_ACTIONS.has(action)) {
    return Response.json(
      { error: "RPC action not allowed" },
      { status: 403, headers: { "Cache-Control": "no-store" } }
    );
  }

  const rpcUrls = (env.NANO_RPC_URL || DEFAULT_RPC_URLS)
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  let lastStatus = 502;
  let lastError = "All upstream Nano RPC endpoints failed";

  for (const rpcUrl of rpcUrls) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), RPC_TIMEOUT_MS);
    try {
      const upstream = await fetch(rpcUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: rawBody,
        signal: controller.signal,
      });

      const text = await upstream.text();
      if (upstream.status === 429 || upstream.status >= 500) {
        lastStatus = upstream.status;
        lastError = `Upstream RPC returned HTTP ${upstream.status}`;
        continue;
      }

      // Validate upstream returned JSON object
      try {
        const check: unknown = JSON.parse(text);
        if (!check || typeof check !== "object" || Array.isArray(check)) {
          lastError = "Upstream RPC returned non-object JSON";
          continue;
        }
      } catch {
        lastError = "Upstream RPC returned invalid JSON";
        continue;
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

  return Response.json(
    { error: lastError },
    {
      status: lastStatus === 429 ? 503 : 502,
      headers: { "Cache-Control": "no-store" },
    }
  );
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
