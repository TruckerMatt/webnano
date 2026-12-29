import { describe, it, expect } from "vitest";
import { parseNanoPaymentInput, parseWebPayQuery } from "../src/core/uri";

const ADDR = "nano_1b5ggqf3bue5urkm3k6xh9a5iwz6jsqi5d8kd3br5h1gomrmbjofn4a7e11d";
const ADDR_XRB = `xrb_${ADDR.slice(5)}`;
const EXACT_RAW = "10000000000000027951636102477";

describe("URI & web pay query parsing (full 30-decimal raw precision)", () => {
  it("parses nano:, nano://, xrb:, and plain addresses without losing raw precision", () => {
    expect(parseNanoPaymentInput(ADDR)).toEqual({ to: ADDR });
    expect(parseNanoPaymentInput(ADDR_XRB)).toEqual({ to: ADDR });

    const u1 = parseNanoPaymentInput(
      `nano:${ADDR}?amount=${EXACT_RAW}&label=Coffee%20Tip`
    );
    expect(u1).toEqual({
      to: ADDR,
      amountRaw: EXACT_RAW,
      memo: "Coffee Tip",
    });

    const u2 = parseNanoPaymentInput(
      `nano://${ADDR_XRB}?amount=${EXACT_RAW}&message=x402`
    );
    expect(u2).toEqual({
      to: ADDR,
      amountRaw: EXACT_RAW,
      memo: "x402",
    });

    // Rejects invalid addresses and malformed amounts
    expect(parseNanoPaymentInput("nano:nano_invalid?amount=100")).toBeNull();
    expect(parseNanoPaymentInput(`nano:${ADDR}?amount=-5`)).toBeNull();
    expect(parseNanoPaymentInput(`nano:${ADDR}?amount=0.001`)).toBeNull();
  });

  it("validates web pay queries strictly (HTTPS/localhost origin & reqId)", () => {
    const ok = parseWebPayQuery(
      `?action=pay&to=${ADDR}&amountRaw=${EXACT_RAW}&memo=Unlock&origin=${encodeURIComponent("https://nano402-edge.betatestermatt.workers.dev")}&reqId=abc_123-xyz`
    );
    expect(ok).toEqual({
      to: ADDR,
      amountRaw: EXACT_RAW,
      memo: "Unlock",
      origin: "https://nano402-edge.betatestermatt.workers.dev",
      reqId: "abc_123-xyz",
      isPayRequest: true,
    });

    // Allows localhost http origin for dev
    expect(
      parseWebPayQuery(
        `?action=pay&to=${ADDR}&amountRaw=1&origin=http://localhost:8787`
      )?.origin
    ).toBe("http://localhost:8787");

    // Rejects dangerous/insecure origins and bad reqIds
    expect(
      parseWebPayQuery(
        `?action=pay&to=${ADDR}&amountRaw=1&origin=javascript:alert(1)`
      )
    ).toBeNull();
    expect(
      parseWebPayQuery(
        `?action=pay&to=${ADDR}&amountRaw=1&origin=http://evil.example`
      )
    ).toBeNull();
    expect(
      parseWebPayQuery(
        `?action=pay&to=${ADDR}&amountRaw=1&reqId=bad!id`
      )
    ).toBeNull();
    expect(parseWebPayQuery(`?action=other&to=${ADDR}`)).toBeNull();
  });
});
