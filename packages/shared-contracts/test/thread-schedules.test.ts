import { describe, expect, it } from "vitest";

import {
  scheduleAddSchema,
  scheduleIdSchema,
  scheduleTargetSchema,
} from "../src/thread-schedules.js";

describe("thread schedule contracts", () => {
  it("accepts each supported trigger and optional schedule fields", () => {
    expect(
      scheduleAddSchema.parse({
        threadId: "thread-1",
        trigger: { kind: "cron", expression: "0 9 * * MON-FRI", timeZone: "Asia/Shanghai" },
        message: "check the build",
        label: "morning",
        maxRuns: 3,
        misfire: "skip",
        requestId: "request-1",
      }),
    ).toMatchObject({ threadId: "thread-1", message: "check the build" });
    expect(
      scheduleAddSchema.parse({
        threadId: "thread-1",
        trigger: { kind: "at", at: "2026-12-01T09:00:00.000Z" },
        message: "once",
      }).trigger,
    ).toEqual({ kind: "at", at: "2026-12-01T09:00:00.000Z" });
    expect(
      scheduleAddSchema.parse({
        threadId: "thread-1",
        trigger: { kind: "delay", delayMs: 15_000 },
        message: "later",
      }).trigger,
    ).toEqual({ kind: "delay", delayMs: 15_000 });
  });

  it("rejects invalid targets, IDs and schedule payloads", () => {
    expect(() => scheduleTargetSchema.parse({ threadId: "" })).toThrow();
    expect(() => scheduleIdSchema.parse({ threadId: "thread-1", id: "" })).toThrow();
    expect(() =>
      scheduleAddSchema.parse({
        threadId: "thread-1",
        trigger: { kind: "delay", delayMs: 0 },
        message: "later",
      }),
    ).toThrow();
  });
});
