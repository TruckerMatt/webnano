import { describe, it, expect } from "vitest";
import worker from "../worker";

describe("WebNano PWA Worker (/rpc proxy & security headers)", () => {
  it("adds CSP & camera Permissions-Policy to static assets", async () => {
    const env = {
      ASSETS: {
        fetch: async () => new Response("<html>ok</html>", { status: 200 }),
      },
    };
    const res = await worker.fetch(new Request("https://wallet.example/"), env);
    expect(res.status).toBe(200);
    expect(res.headers.get("Permissions-Policy")).toBe("camera=(self)");
    expect(res.headers.get("Content-Security-Policy")).toContain("wasm-unsafe-eval");
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
  });

  it("enforces /rpc allowlist, size limit, and multi-RPC failover", async () => {
    const env = {
      NANO_RPC_URL: "https://rpc1.example,https://rpc2.example",
      ASSETS: { fetch: async () => new Response("nope", { status: 404 }) },
    };

    // Disallowed action rejected 403
    const forbidden = await worker.fetch(
      new Request("https://wallet.example/rpc", {
        method: "POST",
        body: JSON.stringify({ action: "stop" }),
      }),
      env
    );
    expect(forbidden.status).toBe(403);

    // Oversized body rejected 413
    const tooBig = await worker.fetch(
      new Request("https://wallet.example/rpc", {
        method: "POST",
        body: JSON.stringify({ action: "account_info", pad: "x".repeat(40_000) }),
      }),
      env
    );
    expect(tooBig.status).toBe(413);

    // GET rejected 405
    expect(
      (await worker.fetch(new Request("https://wallet.example/rpc"), env)).status
    ).toBe(405);

    // Failover rpc1 (429) -> rpc2 (200)
    const origFetch = globalThis.fetch;
    const seen: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      seen.push(String(url));
      if (String(url).includes("rpc1")) {
        return new Response(JSON.stringify({ error: "rate limited" }), {
          status: 429,
        });
      }
      return new Response(JSON.stringify({ balance: "123" }), { status: 200 });
    }) as typeof fetch;

    try {
      const ok = await worker.fetch(
        new Request("https://wallet.example/rpc", {
          method: "POST",
          body: JSON.stringify({ action: "account_info", account: "nano_test" }),
        }),
        env
      );
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ balance: "123" });
      expect(seen).toEqual(["https://rpc1.example", "https://rpc2.example"]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
