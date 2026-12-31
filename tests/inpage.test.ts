import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("tells the page which block to look up, and that a timed out payment may still be made", async () => {
  vi.useFakeTimers();
  let onMessage: (e: unknown) => void = () => undefined;
  const requests: Array<{ id: string }> = [];
  const page: Record<string, any> = {
    location: { origin: "https://shop.example" },
    addEventListener: (_type: string, listener: typeof onMessage) => void (onMessage = listener),
    postMessage: (m: { id: string }) => void requests.push(m),
    dispatchEvent: () => true,
  };
  vi.stubGlobal("window", page);
  // @ts-expect-error: a plain script, not a module
  await import("../src/extension/inpage");

  const failed = page.nano.send({}).catch((e: unknown) => e);
  const error = { code: "BROADCAST_AMBIGUOUS", message: "may have been sent", hash: "AB" };
  onMessage({
    source: page,
    origin: page.location.origin,
    data: {
      channel: "webnano-provider-v1",
      direction: "from-extension",
      id: requests[0].id,
      ok: false,
      error,
    },
  });
  expect(await failed).toMatchObject(error);

  const late = page.nano.send({}).catch((e: unknown) => e);
  vi.runAllTimers();
  expect(await late).toMatchObject({
    code: "TIMEOUT",
    message: expect.stringContaining("may still be made"),
  });
});
