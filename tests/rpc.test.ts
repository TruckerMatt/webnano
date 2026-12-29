import { describe, it, expect, vi } from "vitest";
import { HttpNanoWalletRpcClient } from "../src/core/rpc";

const ADDR = "nano_1b5ggqf3bue5urkm3k6xh9a5iwz6jsqi5d8kd3br5h1gomrmbjofn4a7e11d";

describe("HttpNanoWalletRpcClient", () => {
  it("treats Account not found as unopened and rejects malformed account_info", async () => {
    const client = new HttpNanoWalletRpcClient("https://rpc.example", {
      fetchImpl: async () =>
        new Response(JSON.stringify({ error: "Account not found" }), {
          status: 200,
        }),
    });
    expect((await client.accountInfo(ADDR)).unopened).toBe(true);

    const malformed = new HttpNanoWalletRpcClient("https://rpc.example", {
      fetchImpl: async () => new Response("{}", { status: 200 }),
    });
    await expect(malformed.accountInfo(ADDR)).rejects.toThrow(/malformed/i);
  });

  it("parses receivable, retries work_generate without difficulty, and strips extra fields on process()", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const mockFetch = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      calls.push(body);
      if (body.action === "receivable") {
        return new Response(
          JSON.stringify({
            blocks: {
              ["a".repeat(64)]: { amount: "1000", source: ADDR },
              "bad-hash": { amount: "1000" },
            },
          })
        );
      }
      if (body.action === "work_generate") {
        if (body.difficulty) {
          return new Response(JSON.stringify({ error: "difficulty not allowed" }));
        }
        return new Response(JSON.stringify({ work: "1234567890abcdef" }));
      }
      if (body.action === "process") {
        return new Response(JSON.stringify({ hash: "b".repeat(64) }));
      }
      return new Response("{}", { status: 400 });
    });

    const client = new HttpNanoWalletRpcClient("https://rpc.example", {
      fetchImpl: mockFetch,
    });

    const rec = await client.receivable(ADDR);
    expect(Object.keys(rec)).toEqual(["A".repeat(64)]);

    const work = await client.workGenerate("C".repeat(64), "send");
    expect(work).toBe("1234567890ABCDEF");

    const proc = await client.process(
      {
        type: "state",
        account: ADDR,
        previous: "0".repeat(64),
        representative: ADDR,
        balance: "0",
        link: "0".repeat(64),
        signature: "0".repeat(128),
        work,
        extra: "strip-me",
      } as never,
      "open"
    );
    expect(proc.hash).toBe("B".repeat(64));
    const sentBlock = calls[calls.length - 1].block as Record<string, unknown>;
    expect("extra" in sentBlock).toBe(false);
  });

  it("throws descriptive errors on invalid JSON and timeout", async () => {
    const badJson = new HttpNanoWalletRpcClient("https://rpc.example", {
      fetchImpl: async () => new Response("<html>502</html>", { status: 502 }),
    });
    await expect(badJson.receivable(ADDR)).rejects.toThrow(/invalid JSON/i);

    const timeout = new HttpNanoWalletRpcClient("https://rpc.example", {
      timeoutMs: 10,
      fetchImpl: (_u, init) =>
        new Promise((_res, rej) => {
          init?.signal?.addEventListener("abort", () => {
            const e = new Error("abort");
            e.name = "AbortError";
            rej(e);
          });
        }),
    });
    await expect(timeout.workGenerate("A".repeat(64), "send")).rejects.toThrow(
      /timed out/i
    );
  });

  it("supports multi-RPC failover, localWorkGenerate priority + fallback, accountHistory, and unbound fetch", async () => {
    const calledUrls: string[] = [];
    const client = new HttpNanoWalletRpcClient(
      "https://rpc1.example, https://rpc2.example",
      {
        localWorkGenerate: async () => "abcdef0123456789",
        fetchImpl: async (url, init) => {
          calledUrls.push(String(url));
          if (String(url).includes("rpc1")) {
            return new Response(JSON.stringify({ error: "Rate limit" }), {
              status: 429,
            });
          }
          const body = JSON.parse(String(init?.body)) as { action?: string };
          if (body.action === "account_history") {
            return new Response(
              JSON.stringify({
                history: [
                  {
                    type: "receive",
                    account: ADDR,
                    amount: "1000",
                    hash: "a".repeat(64),
                    local_timestamp: "1700000000",
                  },
                ],
              })
            );
          }
          return new Response(JSON.stringify({ work: "1111222233334444" }));
        },
      }
    );

    // localWorkGenerate succeeds without hitting RPC
    expect(await client.workGenerate("C".repeat(64), "send")).toBe(
      "ABCDEF0123456789"
    );
    expect(calledUrls).toHaveLength(0);

    // accountHistory fails over from rpc1 (429) -> rpc2 (200)
    const hist = await client.accountHistory(ADDR, 5);
    expect(hist).toHaveLength(1);
    expect(hist[0].hash).toBe("A".repeat(64));
    expect(calledUrls).toEqual(["https://rpc1.example", "https://rpc2.example"]);

    // Falls back to remote work_generate when localWorkGenerate throws
    const fallbackClient = new HttpNanoWalletRpcClient("https://rpc2.example", {
      localWorkGenerate: async () => {
        throw new Error("GPU unavailable");
      },
      fetchImpl: async () =>
        new Response(JSON.stringify({ work: "9999aaaabbbbcccc" })),
    });
    expect(await fallbackClient.workGenerate("C".repeat(64), "open")).toBe(
      "9999AAAABBBBCCCC"
    );

    // Never binds global fetch to client instance
    const origFetch = globalThis.fetch;
    let capturedThis: unknown = "unset";
    globalThis.fetch = function (this: unknown) {
      capturedThis = this;
      return Promise.resolve(
        new Response(JSON.stringify({ error: "Account not found" }))
      );
    } as typeof fetch;
    try {
      const unbound = new HttpNanoWalletRpcClient("https://rpc.example");
      await unbound.accountInfo(ADDR);
      expect(capturedThis).not.toBe(unbound);
    } finally {
      globalThis.fetch = origFetch;
    }

    // Failover on HTTP 403 and retriable HTTP 200 error
    const failUrls: string[] = [];
    const failClient = new HttpNanoWalletRpcClient(
      "https://r1.example,https://r2.example,https://r3.example",
      {
        fetchImpl: async (url) => {
          failUrls.push(String(url));
          if (String(url).includes("r1")) {
            return new Response(JSON.stringify({ error: "Forbidden" }), {
              status: 403,
            });
          }
          if (String(url).includes("r2")) {
            return new Response(JSON.stringify({ error: "RPC control is disabled" }), {
              status: 200,
            });
          }
          return new Response(JSON.stringify({ work: "aaaabbbbccccdddd" }), {
            status: 200,
          });
        },
      }
    );
    expect(await failClient.workGenerate("C".repeat(64), "send")).toBe(
      "AAAABBBBCCCCDDDD"
    );
    expect(failUrls).toEqual([
      "https://r1.example",
      "https://r2.example",
      "https://r3.example",
    ]);
  });
});
