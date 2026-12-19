import { describe, expect, it } from "vitest";
import { canonicalUtc, isoFromEpochMicros } from "./timestamp.ts";

describe("canonicalUtc", () => {
  it("renders RFC 3339 times as UTC with microseconds", () => {
    expect(canonicalUtc("2026-03-01T12:00:00.123456+02:00")).toBe("2026-03-01T10:00:00.123456Z");
    expect(canonicalUtc("2026-03-01t10:00:00z")).toBe("2026-03-01T10:00:00.000000Z");
    expect(canonicalUtc("2026-03-01 10:00:00.5Z")).toBe("2026-03-01T10:00:00.500000Z");
    expect(canonicalUtc("2026-03-02T03:00:00+17:00")).toBe("2026-03-01T10:00:00.000000Z");
    expect(canonicalUtc("2024-02-29T23:30:00-01:00")).toBe("2024-03-01T00:30:00.000000Z");
    expect(canonicalUtc("0001-01-01T00:00:00Z")).toBe("0001-01-01T00:00:00.000000Z");
    expect(canonicalUtc("9999-12-31T23:59:59.999999Z")).toBe("9999-12-31T23:59:59.999999Z");
    expect(canonicalUtc("0050-06-01T00:00:00Z")).toBe("0050-06-01T00:00:00.000000Z");
  });

  it("returns null for times it cannot compare exactly", () => {
    for (const text of [
      "0000-01-01T00:00:00Z",
      "0001-01-01T00:00:00+01:00",
      "9999-12-31T23:00:00-02:00",
      "2026-12-31T23:59:60Z",
      "2026-01-01T00:00:00.1234567Z",
      "2026-02-29T00:00:00Z",
      "2026-04-31T00:00:00Z",
      "2026-13-01T00:00:00Z",
      "2026-01-01T24:00:00Z",
      "2026-01-01T00:00:00+24:00",
      "2026-01-01T00:00:00+02:60",
      "2026-01-01T00:00:00",
      "2026-01-01T00:00:00+0200",
      "2026-01-01T00:00:00.Z",
      " 2026-01-01T00:00:00Z",
      "２０２６-01-01T00:00:00Z",
    ]) {
      expect({ text, result: canonicalUtc(text) }).toEqual({ text, result: null });
    }
  });

  it("agrees with Date for random instants and offsets", () => {
    let seed = 20261218;
    const random = (): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const min = Date.parse("0001-01-02T00:00:00Z");
    const max = Date.parse("9999-12-30T00:00:00Z");
    for (let index = 0; index < 500; index += 1) {
      const instant = Math.floor(min + random() * (max - min));
      const micros = Math.floor(random() * 1000);
      const offset = Math.floor(random() * (2 * 23 * 60 + 1)) - 23 * 60;
      const local = new Date(instant + offset * 60_000).toISOString();
      const sign = offset < 0 ? "-" : "+";
      const zone = `${sign}${String(Math.floor(Math.abs(offset) / 60)).padStart(2, "0")}:${String(Math.abs(offset) % 60).padStart(2, "0")}`;
      const text = local.replace(/Z$/, `${String(micros).padStart(3, "0")}${zone}`);
      const expected = new Date(instant).toISOString().replace(/Z$/, `${String(micros).padStart(3, "0")}Z`);
      expect({ text, result: canonicalUtc(text) }).toEqual({ text, result: expected });
    }
  });
});

describe("isoFromEpochMicros", () => {
  it("keeps the microseconds a Date would drop", () => {
    expect(isoFromEpochMicros("0")).toBe("1970-01-01T00:00:00.000000Z");
    expect(isoFromEpochMicros("1772359200123456")).toBe("2026-03-01T10:00:00.123456Z");
    expect(isoFromEpochMicros("1772359200000001")).toBe("2026-03-01T10:00:00.000001Z");
    expect(isoFromEpochMicros("-1")).toBe("1969-12-31T23:59:59.999999Z");
  });
});
