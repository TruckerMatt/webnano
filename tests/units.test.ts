import { describe, it, expect } from "vitest";
import {
  formatXnoDisplay,
  isValidNanoAddress,
  normalizeNanoAddress,
  parseSendAmountRaw,
  rawToXno,
  xnoToRaw,
} from "../src/core/units";

const MERCHANT =
  "nano_1b5ggqf3bue5urkm3k6xh9a5iwz6jsqi5d8kd3br5h1gomrmbjofn4a7e11d";

describe("units helpers", () => {
  it("formats XNO display without collapsing >= 1 XNO balances with dust to < 0.000001", () => {
    expect(formatXnoDisplay(xnoToRaw("5") + 1n)).toBe("5");
    expect(formatXnoDisplay(xnoToRaw("1") + 1n)).toBe("1");
    expect(formatXnoDisplay(xnoToRaw("0.0000000001"))).toBe("< 0.000001");
    expect(formatXnoDisplay(1n)).toBe("< 0.000001");
    expect(formatXnoDisplay(xnoToRaw("1.23456789"))).toBe("1.234567");
    expect(formatXnoDisplay(xnoToRaw("2.5"))).toBe("2.5");
    expect(formatXnoDisplay(0n)).toBe("0");
  });

  it("enforces DoS length caps and uint128 bounds on xnoToRaw / rawToXno / parseSendAmountRaw", () => {
    expect(() => xnoToRaw("9".repeat(100))).toThrow();
    expect(() => rawToXno("9".repeat(100))).toThrow();
    expect(() => parseSendAmountRaw({ amountRaw: "9".repeat(100_000) })).toThrow();
    expect(() => parseSendAmountRaw({ amountRaw: "0" })).toThrow();
    expect(() => parseSendAmountRaw({ amountXno: "0" })).toThrow();
    expect(() =>
      parseSendAmountRaw({ amountRaw: ((1n << 128n)).toString() })
    ).toThrow();
    expect(parseSendAmountRaw({ amountXno: "0.0001" })).toBe(10n ** 26n);
  });

  it("normalizes xrb_ addresses and validates checksums", () => {
    const xrb = MERCHANT.replace(/^nano_/, "xrb_");
    expect(normalizeNanoAddress(xrb)).toBe(MERCHANT);
    expect(isValidNanoAddress(xrb)).toBe(true);
    expect(isValidNanoAddress(MERCHANT)).toBe(true);
    expect(isValidNanoAddress(`nano_3${"1".repeat(59)}`)).toBe(false);
  });
});
