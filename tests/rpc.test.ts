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
});
