import { describe, expect, it } from "vitest";

import { parseScheduleCron, scheduleTimerDelay } from "../src/thread-schedule-time.js";

const utc = (year: number, month: number, day: number, hour = 0, minute = 0) =>
  Date.UTC(year, month - 1, day, hour, minute);

describe("parseScheduleCron", () => {
  it("supports lists, ranges, steps, and strictly-after lookup", () => {
    const schedule = parseScheduleCron("5,20-30/5 9-10 * * 1-5", "UTC");

    expect(schedule.next(utc(2025, 1, 6, 9, 5))).toBe(utc(2025, 1, 6, 9, 20));
    expect(schedule.next(utc(2025, 1, 6, 9, 25))).toBe(utc(2025, 1, 6, 9, 30));
    expect(schedule.next(utc(2025, 1, 6, 10, 30))).toBe(utc(2025, 1, 7, 9, 5));
  });

  it("uses Sunday 0 and 7 aliases and DOM/DOW OR semantics", () => {
    const schedule = parseScheduleCron("0 0 1 * 7", "UTC");

    expect(schedule.next(utc(2025, 1, 1))).toBe(utc(2025, 1, 5));
    expect(schedule.next(utc(2025, 1, 5))).toBe(utc(2025, 1, 12));
    expect(schedule.next(utc(2025, 1, 31))).toBe(utc(2025, 2, 1));
    expect(parseScheduleCron("0 0 * * 0", "UTC").next(utc(2025, 1, 1))).toBe(utc(2025, 1, 5));
  });

  it("accepts month and weekday names in lists and ranges", () => {
    const schedule = parseScheduleCron("0 8 * Jan,Mar-May Mon-Fri", "UTC");
    expect(schedule.next(utc(2025, 1, 31, 8))).toBe(utc(2025, 3, 3, 8));
    expect(parseScheduleCron("0 8 * DEC SUN", "UTC").next(utc(2025, 1, 1))).toBe(
      utc(2025, 12, 7, 8),
    );
  });

  it("coalesces a nonexistent spring-forward wall time to the first legal instant", () => {
    const schedule = parseScheduleCron("30 2 * * *", "America/New_York");

    expect(schedule.next(utc(2025, 3, 9, 6, 59))).toBe(utc(2025, 3, 9, 7));
  });

  it("fires a fall-back overlapping wall time only once", () => {
    const schedule = parseScheduleCron("30 1 * * *", "America/New_York");
    const firstOccurrence = utc(2025, 11, 2, 5, 30);

    expect(schedule.next(utc(2025, 11, 2, 4, 59))).toBe(firstOccurrence);
    expect(schedule.next(firstOccurrence)).toBe(utc(2025, 11, 3, 6, 30));
    expect(schedule.next(utc(2025, 11, 2, 5, 45))).toBe(utc(2025, 11, 3, 6, 30));
  });

  it("returns null for impossible dates within a bounded search", () => {
    const schedule = parseScheduleCron("0 0 30 2 *", "UTC");

    expect(schedule.next(utc(2025, 1, 1))).toBeNull();
  });

  it("rejects malformed expressions and unknown time zones", () => {
    expect(() => parseScheduleCron("0 0 * *", "UTC")).toThrow(Error);
    expect(() => parseScheduleCron("0 60 * * *", "UTC")).toThrow(Error);
    expect(() => parseScheduleCron("0 0 * * *", "+01:00")).toThrow(Error);
    expect(() => parseScheduleCron("0 0 * * *", "Not/AnIanaZone")).toThrow(Error);
  });
});

describe("scheduleTimerDelay", () => {
  it("clamps a due time delta to the timer window", () => {
    expect(scheduleTimerDelay(10_000, 9_000)).toBe(1_000);
    expect(scheduleTimerDelay(9_000, 10_000)).toBe(0);
    expect(scheduleTimerDelay(50_000, 0)).toBe(30_000);
    expect(scheduleTimerDelay(2 ** 31 + 10_000, 0)).toBe(30_000);
  });
});
