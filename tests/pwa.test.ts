import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AutoLock } from "../src/pwa/auto-lock";
import { UnsettledSends } from "../src/pwa/unsettled";
import headers from "../src/pwa/_headers?raw";
import page from "../src/pwa/index.html?raw";
import worker from "../worker";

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
