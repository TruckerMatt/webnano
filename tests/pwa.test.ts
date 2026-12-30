import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AutoLock } from "../src/pwa/auto-lock";
import { PaymentGuard, UnsettledSends } from "../src/pwa/unsettled";
import { loadVault, replaceVault } from "../src/pwa/vault-store";
import type { EncryptedVault } from "../src/core/vault";
import { WalletService } from "../src/core/wallet-service";
import headers from "../src/pwa/_headers?raw";
import page from "../src/pwa/index.html?raw";
import worker from "../worker";
import { client, Ledger, ME, openBlock, outcome, SHOP, XNO } from "./helpers";

describe("AutoLock", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("locks after the period, and later after activity", () => {
    const lock = vi.fn();
    const auto = new AutoLock(lock);
    auto.bump(1);
    vi.advanceTimersByTime(50_000);
    auto.bump(1);
    vi.advanceTimersByTime(59_999);
    expect(lock).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(lock).toHaveBeenCalledTimes(1);
  });

  it("locks on return when the timer stood still in the background", () => {
    let now = 0;
    const lock = vi.fn();
    const auto = new AutoLock(lock, () => now);
    auto.bump(15);
    now = 3 * 60 * 60_000; // no timer ran
    // Activity on return must not renew an expired period.
    auto.bump(15);
    expect(lock).toHaveBeenCalledTimes(1);
    expect(auto.check()).toBe(false);
  });
});

describe("UnsettledSends", () => {
  it("survives a restart, keeps accounts apart, and forgets settled sends", () => {
    const data = new Map<string, string>();
    const store = {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
      removeItem: (k: string) => void data.delete(k),
    };
    const send = { hash: "A", previous: "P", from: "me", to: "shop", amountRaw: "5", ts: 1 };
    new UnsettledSends(store).add(send);
    new UnsettledSends(store).add({ ...send, hash: "B", from: "other" });
    const later = new UnsettledSends(store);
    expect(later.list("me")).toEqual([send]);
    later.remove("A");
    expect(later.list().map((s) => s.hash)).toEqual(["B"]);
    data.set([...data.keys()][0], "garbage");
    expect(later.list()).toEqual([]);
  });
});

describe("PaymentGuard", () => {
  const PRICE = XNO / 100n;
  const memory = () => {
    const data = new Map<string, string>();
    return {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
      removeItem: (k: string) => void data.delete(k),
    };
  };

  /** A web wallet whose first payment is published while the answer gets lost, or is a lie. */
  function webWallet(reply: "timeout" | { error: string } = "timeout") {
    const ledger = new Ledger();
    ledger.add(openBlock(ME, XNO));
    let lose = true;
    let hidden = "";
    const svc = new WalletService(
      client(ledger, (body) => {
        if (body.action === "account_info") hidden = "";
        if (lose && body.action === "block_info" && body.hash === hidden) {
          return { error: "Block not found" };
        }
        if (!lose || body.action !== "process") return undefined;
        hidden = String(ledger.process(body.block).hash);
        return reply;
      })
    );
    const records = new UnsettledSends(memory());
    const questions: string[] = [];
    let answer = false;
    // A new guard for each step, like an app that was closed and opened again.
    const guard = () => new PaymentGuard(records, () => svc, (q) => (questions.push(q), answer));
    const pay = async (request?: string) => {
      const payment = { from: ME.address, to: SHOP, amountRaw: PRICE, request };
      const cleared = await guard().clear(payment);
      return cleared.kind === "pay"
        ? outcome(guard().send(ME, payment, cleared.warned))
        : { cleared, error: undefined };
    };
    return {
      ledger,
      records,
      questions,
      guard,
      pay,
      recover: () => void (lose = false),
      say: (yes: boolean) => void (answer = yes),
    };
  }

  it("tells the user, after a refresh, that the earlier payment went through", async () => {
    const w = webWallet();
    expect((await w.pay()).error.code).toBe("BROADCAST_AMBIGUOUS");
    w.recover();
    await w.guard().checkAll(ME.address); // Refresh, or unlocking
    expect(w.guard().open(ME.address)).toMatchObject([{ state: "late" }]);
    expect(await w.pay()).toMatchObject({
      cleared: { kind: "stop", message: expect.stringMatching(/went through/) },
    });
    expect(w.ledger.sends).toHaveLength(1);
    // Now the user knows, and may want to pay a second time.
    expect((await w.pay()).error).toBeUndefined();
    expect(w.ledger.sends).toHaveLength(2);
    expect(w.records.list()).toEqual([]);
  });

  it("answers a payment request with the earlier hash only if it is the same request", async () => {
    for (const refresh of [true, false]) {
      const w = webWallet();
      await w.pay("https://shop.example invoice-1");
      w.recover();
      if (refresh) await w.guard().checkAll(ME.address);
      const { hash } = w.ledger.sends[0];
      if (refresh) {
        expect(await w.pay("https://shop.example invoice-1")).toEqual({
          cleared: { kind: "paid", hash },
          error: undefined,
        });
      } else {
        expect(await w.pay("https://shop.example invoice-2")).toMatchObject({
          cleared: { kind: "stop", message: expect.stringContaining(hash.slice(0, 16)) },
        });
        const second = (await w.pay("https://shop.example invoice-2")) as { value: any };
        expect(second.value.hash).toBe(w.ledger.sends[1].hash);
      }
    }
  });

  it("keeps a rejected payment, asks before repeating it, and accepts the answer", async () => {
    const w = webWallet({ error: "Bad signature" });
    expect((await w.pay()).error.code).toBe("BROADCAST_FAILED");
    expect(w.records.list()).toMatchObject([{ state: "rejected", hash: w.ledger.sends[0].hash }]);
    expect(await w.pay()).toMatchObject({ cleared: { kind: "stop" } });
    expect(w.questions).toHaveLength(1);
    expect(w.questions[0]).toMatch(/rejected, but can still go through/);
    // The node still hides the block, but our own chain contains it.
    w.say(true);
    expect((await w.pay()).error.code).toBe("ALREADY_PAID");
    expect(w.ledger.sends).toHaveLength(1);
  });

  it("does not ask again about a rejected payment that the user chose to repeat", async () => {
    const ledger = new Ledger();
    ledger.add(openBlock(ME, XNO));
    let reject = true;
    const svc = new WalletService(
      client(ledger, (b) =>
        reject && b.action === "process" ? { error: "Bad signature" } : undefined
      )
    );
    let asked = 0;
    const guard = new PaymentGuard(new UnsettledSends(memory()), () => svc, () => ++asked > 0);
    const payment = { from: ME.address, to: SHOP, amountRaw: PRICE };
    await outcome(guard.send(ME, payment, new Set()));
    reject = false;
    for (let i = 0; i < 3; i++) {
      const cleared = await guard.clear(payment);
      if (cleared.kind === "pay") await guard.send(ME, payment, cleared.warned);
    }
    expect(asked).toBe(1);
    expect(ledger.sends).toHaveLength(3);
  });

  it("does not let a tab overwrite or delete a wallet that another tab stored", async () => {
    const store = memory();
    const vault = (address: string) =>
      ({ version: 1, ciphertextB64: "x", address }) as unknown as EncryptedVault;
    replaceVault(store, null, vault("first"));
    const stale = loadVault(store);
    expect(() => replaceVault(store, null, vault("other"))).toThrow(/another tab/);
    replaceVault(store, stale, vault("second"));
    expect(() => replaceVault(store, stale, vault("third"))).toThrow(/another tab/);
    expect(() => replaceVault(store, stale, null)).toThrow(/another tab/);
    expect(loadVault(store)!.address).toBe("second");
    replaceVault(store, loadVault(store), null);
    expect(loadVault(store)).toBeNull();
  });
});

describe("content security policy", () => {
  it("is part of the page, for Android, and the same as in the web headers", async () => {
    const meta = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(
      page
    )?.[1];
    expect(meta).toContain("script-src 'self' 'wasm-unsafe-eval';");
    const directives = (csp: string) =>
      csp
        .split(";")
        .map((d) => d.trim())
        .filter((d) => d && !d.startsWith("frame-ancestors")) // not allowed in a meta tag
        .sort();
    const header = /Content-Security-Policy: (.+)/.exec(headers)![1];
    const res = await worker.fetch(new Request("https://wallet.example/"), {
      ASSETS: { fetch: async () => new Response("") },
    });
    expect(directives(header)).toEqual(directives(meta!));
    expect(directives(res.headers.get("Content-Security-Policy")!)).toEqual(directives(meta!));
  });
});
