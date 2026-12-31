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

  it("enforces same-origin, JSON Content-Type, action allowlist, count bounds, size limit, and failover", async () => {
    const env = {
      NANO_RPC_URL: "https://rpc1.example,https://rpc2.example,https://rpc3.example",
      ASSETS: { fetch: async () => new Response("nope", { status: 404 }) },
    };

    // The proxy requires a same-origin Origin header, which browsers send with every POST.
    const jsonHeaders = {
      "Content-Type": "application/json",
      Origin: "https://wallet.example",
    };

    // GET rejected 405
    expect(
      (await worker.fetch(new Request("https://wallet.example/rpc"), env)).status
    ).toBe(405);

    // Cross-origin Origin header rejected 403
    expect(
      (
        await worker.fetch(
          new Request("https://wallet.example/rpc", {
            method: "POST",
            headers: { ...jsonHeaders, Origin: "https://evil.example" },
            body: JSON.stringify({ action: "account_info", account: "nano_test" }),
          }),
          env
        )
      ).status
    ).toBe(403);

    // Cross-site Sec-Fetch-Site rejected 403
    expect(
      (
        await worker.fetch(
          new Request("https://wallet.example/rpc", {
            method: "POST",
            headers: { ...jsonHeaders, "Sec-Fetch-Site": "cross-site" },
            body: JSON.stringify({ action: "account_info", account: "nano_test" }),
          }),
          env
        )
      ).status
    ).toBe(403);

    // Malformed subtype Content-Type rejected 415
    expect(
      (
        await worker.fetch(
          new Request("https://wallet.example/rpc", {
            method: "POST",
            headers: { ...jsonHeaders, "Content-Type": "application/jsonfoo" },
            body: JSON.stringify({ action: "account_info", account: "nano_test" }),
          }),
          env
        )
      ).status
    ).toBe(415);

    // Non-JSON Content-Type rejected 415
    expect(
      (
        await worker.fetch(
          new Request("https://wallet.example/rpc", {
            method: "POST",
            headers: { ...jsonHeaders, "Content-Type": "text/plain" },
            body: JSON.stringify({ action: "account_info", account: "nano_test" }),
          }),
          env
        )
      ).status
    ).toBe(415);

    // Disallowed actions (stop & work_generate) rejected 403
    for (const action of ["stop", "work_generate"]) {
      const forbidden = await worker.fetch(
        new Request("https://wallet.example/rpc", {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({ action }),
        }),
        env
      );
      expect(forbidden.status).toBe(403);
    }

    // Excess count rejected 400
    expect(
      (
        await worker.fetch(
          new Request("https://wallet.example/rpc", {
            method: "POST",
            headers: jsonHeaders,
            body: JSON.stringify({
              action: "account_history",
              account: "nano_test",
              count: "999",
            }),
          }),
          env
        )
      ).status
    ).toBe(400);

    // Oversized body rejected 413
    const tooBig = await worker.fetch(
      new Request("https://wallet.example/rpc", {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ action: "account_info", pad: "x".repeat(40_000) }),
      }),
      env
    );
    expect(tooBig.status).toBe(413);

    // Failover rpc1 (403) -> rpc2 (200 retriable error) -> rpc3 (200 OK)
    const origFetch = globalThis.fetch;
    const seen: string[] = [];
    const seenBodies: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      seen.push(String(url));
      seenBodies.push(String(init?.body ?? ""));
      if (String(url).includes("rpc1")) {
        return new Response(JSON.stringify({ error: "Forbidden" }), {
          status: 403,
        });
      }
      if (String(url).includes("rpc2")) {
        return new Response(JSON.stringify({ error: "Rate limit exceeded" }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ balance: "123" }), { status: 200 });
    }) as typeof fetch;

    try {
      // Duplicate JSON key with disallowed action first must re-serialize safely (no rawBody smuggling!)
      const dupSafe = await worker.fetch(
        new Request("https://wallet.example/rpc", {
          method: "POST",
          headers: { ...jsonHeaders, Origin: "https://wallet.example" },
          body: '{"action":"work_generate","action":"account_info","account":"nano_test"}',
        }),
        env
      );
      expect(dupSafe.status).toBe(200);
      expect(seenBodies[0]).not.toContain("work_generate");
      seen.length = 0;
      seenBodies.length = 0;

      // Duplicate JSON key with disallowed action last is rejected 403
      const dupBlocked = await worker.fetch(
        new Request("https://wallet.example/rpc", {
          method: "POST",
          headers: { ...jsonHeaders, Origin: "https://wallet.example" },
          body: '{"action":"account_info","action":"work_generate"}',
        }),
        env
      );
      expect(dupBlocked.status).toBe(403);

      const ok = await worker.fetch(
        new Request("https://wallet.example/rpc", {
          method: "POST",
          headers: { ...jsonHeaders, Origin: "https://wallet.example" },
          body: JSON.stringify({ action: "account_info", account: "nano_test" }),
        }),
        env
      );
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ balance: "123" });
      expect(seen).toEqual([
        "https://rpc1.example",
        "https://rpc2.example",
        "https://rpc3.example",
      ]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
