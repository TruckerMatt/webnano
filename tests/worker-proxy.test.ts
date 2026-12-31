import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../worker";

const env = {
  NANO_RPC_URL: "https://node-a.test,https://node-b.test",
  ASSETS: { fetch: async () => new Response("") },
};
let ip = 0;
function rpc(body: string | object, headers: Record<string, string> = {}) {
  return worker.fetch(
    new Request("https://wallet.example/rpc", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://wallet.example",
        "CF-Connecting-IP": `192.0.2.${++ip}`,
        ...headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    env
  );
}
function upstream(reply: (url: string) => Response | Promise<Response>) {
  const bodies: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    bodies.push(String(init.body));
    return reply(url);
  });
  return bodies;
}
afterEach(() => void vi.unstubAllGlobals());

describe("/rpc proxy", () => {
  it("forwards only known fields, and never the client's own text", async () => {
    const bodies = upstream(() => Response.json({}));
    await rpc('{"action":"stop","action":"account_info","account":"nano_x","weight":"true"}');
    await rpc({ action: "account_history", account: "nano_x", count: ["7"], raw: "true" });
    await rpc({ action: "receivable", account: "nano_x", threshold: "1", source: "true" });
    await rpc({ action: "block_info", hash: "A", json_block: "true" });
    expect(bodies.map((b) => JSON.parse(b))).toEqual([
      { action: "account_info", account: "nano_x" },
      { action: "account_history", account: "nano_x", count: "7" },
      { action: "receivable", account: "nano_x", count: "50", source: "true" },
      { action: "block_info", hash: "A", json_block: "true" },
    ]);
    expect(bodies[0]).not.toContain("stop");
  });

  it("refuses requests without a same-origin Origin header", async () => {
    const bodies = upstream(() => Response.json({}));
    const res = await worker.fetch(
      new Request("https://wallet.example/rpc", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "account_info", account: "nano_x" }),
      }),
      env
    );
    expect(res.status).toBe(403);
    expect(bodies).toEqual([]);
  });

  it("limits each client, and counts one IPv6 network as one client", async () => {
    upstream(() => Response.json({}));
    const ask = async (from: string) =>
      (await rpc({ action: "account_info", account: "x" }, { "CF-Connecting-IP": from })).status;
    const statuses: number[] = [];
    for (let i = 0; i < 130; i++) statuses.push(await ask(`2001:db8:1:2::${i.toString(16)}`));
    expect(statuses[0]).toBe(200);
    expect(statuses.at(-1)).toBe(429);
    expect(await ask("2001:db8:1:3::1")).toBe(200);
  });

  it("marks a rejection as uncertain once an earlier node may have published the block", async () => {
    const body = { action: "process", json_block: "true", subtype: "send", block: {} };
    const reject = () => Response.json({ error: "Bad signature" });
    upstream((url) => (url.includes("node-a") ? new Response("x", { status: 502 }) : reject()));
    expect(await (await rpc(body)).json()).toEqual({ error: "Bad signature", uncertain: true });
    upstream(() => Promise.reject(new Error("reset")));
    expect(await (await rpc(body)).json()).toEqual({ error: "reset", uncertain: true });
    upstream(() => Response.json({ error: "Fork" }));
    expect(await (await rpc(body)).json()).toMatchObject({ uncertain: true });
    upstream(reject);
    expect(await (await rpc(body)).json()).toEqual({ error: "Bad signature" });
  });
});
