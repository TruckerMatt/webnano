import { describe, it, expect } from "vitest";
import { isExtensionUiSender, validateProviderSender } from "../src/core/sender";

const EXT_ID = "abcdefghijklmnopabcdefghijklmnop";
const EXT_PREFIX = `chrome-extension://${EXT_ID}/`;

describe("MV3 sender validation", () => {
  it("accepts top-level http(s) senders from this extension and prefers sender.origin", () => {
    expect(
      validateProviderSender(
        {
          id: EXT_ID,
          frameId: 0,
          origin: "https://app.example",
          url: "https://app.example/pay",
          tab: { url: "https://top.example/" },
        },
        EXT_ID
      )
    ).toBe("https://app.example");

    // Falls back to sender.url BEFORE sender.tab.url
    expect(
      validateProviderSender(
        {
          id: EXT_ID,
          frameId: 0,
          url: "https://frame.example/page",
          tab: { url: "https://top.example/" },
        },
        EXT_ID
      )
    ).toBe("https://frame.example");
  });

  it("rejects iframes, opaque null origins, foreign extension IDs, and chrome:// URLs", () => {
    expect(
      validateProviderSender(
        { id: EXT_ID, frameId: 1, origin: "https://evil.example" },
        EXT_ID
      )
    ).toBeNull();
    expect(
      validateProviderSender(
        { id: EXT_ID, frameId: 0, origin: "null" },
        EXT_ID
      )
    ).toBeNull();
    expect(
      validateProviderSender(
        { id: "other-ext", frameId: 0, origin: "https://app.example" },
        EXT_ID
      )
    ).toBeNull();
    expect(
      validateProviderSender(
        { id: EXT_ID, frameId: 0, origin: "chrome://settings" },
        EXT_ID
      )
    ).toBeNull();
  });

  it("restricts UI requests strictly to extension-origin pages", () => {
    expect(
      isExtensionUiSender(
        { id: EXT_ID, url: `${EXT_PREFIX}popup.html` },
        EXT_ID,
        EXT_PREFIX
      )
    ).toBe(true);
    expect(
      isExtensionUiSender(
        { id: EXT_ID, url: "https://app.example/popup.html" },
        EXT_ID,
        EXT_PREFIX
      )
    ).toBe(false);
  });
});
