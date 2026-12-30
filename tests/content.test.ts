import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("names the block of a payment that got no answer, after a worker restart or in time", async () => {
  vi.useFakeTimers();
  let onMessage: (e: unknown) => void = () => undefined;
  const answers: any[] = [];
  const sent: string[] = [];
  const page: Record<string, any> = {
    location: { origin: "https://shop.example" },
    addEventListener: (_type: string, listener: typeof onMessage) => void (onMessage = listener),
    postMessage: (m: unknown) => void answers.push(m),
  };
  const runtime = {
    lastError: undefined as { message: string } | undefined,
    sendMessage: (message: any, reply: (r?: unknown) => void) => {
      if (message.type === "WEBNANO_SEND_OUTCOME") {
        expect(message).toEqual({ type: message.type, requestId: sent.at(-1) });
        // In Chrome, lastError is only set during the callback that it belongs to.
        runtime.lastError = undefined;
        reply(found);
      } else if (sent.push(message.requestId) && dead) {
        runtime.lastError = { message: "The message channel closed." };
        reply();
        runtime.lastError = undefined;
      }
    },
  };
  let found: unknown = { code: "BROADCAST_AMBIGUOUS", message: "signed", hash: "AB" };
  let dead = true;
  vi.stubGlobal("window", page);
  vi.stubGlobal("chrome", { runtime });
  // @ts-expect-error: a plain script, not a module
  await import("../src/extension/content");
  const request = (id: string) =>
    onMessage({
      source: page,
      origin: page.location.origin,
      data: {
        channel: "webnano-provider-v1",
        direction: "to-extension",
        id,
        method: "send",
        params: {},
      },
    });

  request("a");
  expect(answers.pop()).toMatchObject({ id: "a", ok: false, error: found });

  dead = false;
  request("b");
  vi.advanceTimersByTime(4 * 60_000);
  expect(answers).toEqual([]);
  // The page itself gives up after five minutes.
  vi.advanceTimersByTime(59_000);
  expect(answers.pop()).toMatchObject({ id: "b", ok: false, error: found });

  dead = true;
  found = null;
  request("c");
  expect(answers.pop()).toMatchObject({
    id: "c",
    error: { code: "EXTENSION_ERROR", message: expect.stringContaining("may still be made") },
  });
  // Even if the page uses an id twice, these are two requests.
  request("c");
  expect(new Set(sent).size).toBe(4);
});
