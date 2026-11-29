import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DelegationControlError } from "../src/delegation-types.js";
import { ThreadScheduler, type ScheduleSendInput } from "../src/thread-scheduler.js";
import { ThreadScheduleStore, type StoredThreadSchedule } from "../src/thread-schedule-store.js";

const roots: string[] = [];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(Date.UTC(2026, 0, 1, 0, 0, 0));
});

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function root(): Promise<string> {
  const value = await mkdtemp(path.join(tmpdir(), "codexhost-scheduler-"));
  roots.push(value);
  return value;
}

async function settle(): Promise<void> {
  await Promise.resolve();
  await vi.advanceTimersByTimeAsync(0);
}

describe("ThreadScheduler", () => {
  it("keeps a pre-call timeout with a durable marker retryable", async () => {
    const directory = await root();
    let timeOut: (() => void) | undefined;
    let attempts = 0;
    const scheduler = new ThreadScheduler({
      directory,
      target: async (threadId) => ({ threadId, kind: "native" }),
      attemptTimeoutMs: 101,
      setTimeout(callback, delay) {
        if (delay === 101) timeOut = callback;
        return setTimeout(callback, delay);
      },
      send: async (input) => {
        await input.beforeStart();
        if (++attempts === 1) {
          timeOut?.();
          expect(input.signal.aborted).toBe(true);
          throw new DelegationControlError("DELEGATION_FAILED", "Cancelled before RPC", {
            notStarted: true,
          });
        }
        return { turnId: "retry-turn" };
      },
    });
    try {
      await scheduler.start();
      const threadId = "thread-1";
      const { id } = await scheduler.add(
        { threadId, trigger: { kind: "delay", delayMs: 100 }, message: "body" },
        "local-cli",
      );
      await vi.advanceTimersByTimeAsync(100);
      await vi.waitFor(async () =>
        expect(await scheduler.get({ threadId, id })).toMatchObject({
          state: "active",
          pending: { phase: "queued", attempt: 1 },
          lastError: { details: { notStarted: true } },
        }),
      );
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.waitFor(async () =>
        expect(await scheduler.get({ threadId, id })).toMatchObject({
          state: "completed",
          lastRun: { outcome: "accepted", turnId: "retry-turn" },
        }),
      );
    } finally {
      await scheduler.stop();
    }
  });
  it.each(["accepted", "busy", "shutdown abort", "unresolved send"] as const)(
    "preserves the recoverable state for %s during shutdown",
    async (outcome) => {
      const directory = await root();
      const threadId = "thread-1";
      const stopped = Promise.withResolvers<Promise<void>>();
      const target = async (id: string) => ({ threadId: id, kind: "native" as const });
      const scheduler = new ThreadScheduler({
        directory,
        target,
        send: async (input) => {
          await input.beforeStart();
          stopped.resolve(scheduler.stop());
          if (outcome === "busy") throw new DelegationControlError("THREAD_BUSY", "Busy");
          if (outcome === "unresolved send")
            return Promise.withResolvers<{ turnId: string }>().promise;
          if (outcome === "shutdown abort") {
            throw Object.assign(
              new DelegationControlError("DELEGATION_FAILED", "Cancelled before RPC", {
                notStarted: true,
              }),
              { cause: input.signal.reason },
            );
          }
          return { turnId: "received-turn" };
        },
      });
      const reopened = new ThreadScheduler({
        directory,
        target,
        send: async () => {
          throw new Error("The reopened Host must not send during inspection");
        },
        now: () => Date.UTC(2026, 0, 1),
      });
      try {
        await scheduler.start();
        const plan = await scheduler.add(
          { threadId, trigger: { kind: "delay", delayMs: 100 }, message: "body" },
          "local-cli",
        );
        await vi.advanceTimersByTimeAsync(100);
        await stopped.promise;
        if (outcome === "shutdown abort" || outcome === "unresolved send") {
          const persisted = JSON.parse(
            await readFile(path.join(directory, `${plan.id}.json`), "utf8"),
          );
          expect(persisted).toMatchObject({ plan: { pending: { phase: "dispatching" } } });
        }
        await reopened.start();
        expect(await reopened.get({ threadId, id: plan.id })).toMatchObject(
          outcome === "accepted"
            ? {
                state: "completed",
                successfulRuns: 1,
                lastRun: { outcome: "accepted", turnId: "received-turn" },
              }
            : outcome === "busy"
              ? {
                  state: "active",
                  pending: { phase: "queued" },
                  lastError: { code: "THREAD_BUSY" },
                }
              : { state: "failed", lastRun: { outcome: "unknown" } },
        );
      } finally {
        await scheduler.stop();
        await reopened.stop();
      }
    },
  );
  it("persists the resolved target and commits only after beforeStart", async () => {
    const directory = path.join(await root(), "schedules");
    const sends: ScheduleSendInput[] = [];
    const scheduler = new ThreadScheduler({
      directory,
      target: async (threadId) => ({ threadId, kind: "external", harnessId: "fixture" }),
      send: async (input) => {
        sends.push(input);
        await input.beforeStart();
        return { turnId: "turn-1" };
      },
    });
    await scheduler.start();
    const added = await scheduler.add(
      { threadId: "thread-1", trigger: { kind: "delay", delayMs: 1 }, message: "raw body" },
      "owner-1",
    );
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(async () =>
      expect((await scheduler.get({ threadId: "thread-1", id: added.id }))?.state).toBe(
        "completed",
      ),
    );

    expect(sends).toHaveLength(1);
    expect(sends[0]?.message).toContain("[codexhost schedule]");
    expect(sends[0]?.message).toContain(added.id);
    expect(sends[0]?.message).toContain("raw body");
    expect(
      JSON.parse(await readFile(path.join(directory, `${added.id}.json`), "utf8")),
    ).toMatchObject({
      plan: { target: { kind: "external", harnessId: "fixture" } },
    });
    await scheduler.stop();
  });

  it("replays a requestId by owner without revalidating an expired at trigger", async () => {
    const directory = path.join(await root(), "schedules");
    let targetCalls = 0;
    const scheduler = new ThreadScheduler({
      directory,
      target: async (threadId) => {
        targetCalls += 1;
        return { threadId, kind: "native" };
      },
      send: async () => ({ turnId: "turn-1" }),
    });
    await scheduler.start();
    const input = {
      threadId: "thread-1",
      trigger: { kind: "at" as const, at: "2026-01-01T00:00:01.000Z" },
      message: "once",
      requestId: "request-1",
    };
    const [first, concurrent] = await Promise.all([
      scheduler.add(input, "owner-1"),
      scheduler.add(input, "owner-1"),
    ]);
    expect(concurrent.id).toBe(first.id);
    expect((await scheduler.list({ threadId: input.threadId })).schedules).toHaveLength(1);
    const initialLookups = targetCalls;
    vi.setSystemTime(Date.UTC(2026, 0, 1, 1, 0, 0));
    const replay = await scheduler.add(input, "owner-1");
    expect(replay.id).toBe(first.id);
    expect(targetCalls).toBe(initialLookups);
    await expect(
      scheduler.add({ ...input, message: "different" }, "owner-1"),
    ).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      details: { scheduleCode: "SCHEDULE_CONFLICT" },
    });
    const otherOwner = await scheduler.add(
      { ...input, trigger: { kind: "delay", delayMs: 1 } },
      "owner-2",
    );
    expect(otherOwner.id).not.toBe(first.id);
    await scheduler.stop();
  });

  it("does not admit a canceled queued attempt in a cancel race", async () => {
    const directory = path.join(await root(), "schedules");
    const sends: ScheduleSendInput[] = [];
    const scheduler = new ThreadScheduler({
      directory,
      target: async (threadId) => ({ threadId, kind: "native" }),
      send: async (input) => {
        sends.push(input);
        await new Promise<never>((_, reject) => {
          input.signal.addEventListener("abort", () => reject(input.signal.reason), { once: true });
        });
        return { turnId: "never" };
      },
    });
    await scheduler.start();
    const added = await scheduler.add(
      { threadId: "thread-1", trigger: { kind: "delay", delayMs: 1 }, message: "cancel me" },
      "owner-1",
    );
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(sends).toHaveLength(1));
    const address = { threadId: "thread-1", id: added.id };
    const [canceled, replay] = await Promise.all([
      scheduler.cancel(address),
      scheduler.cancel(address),
    ]);
    expect(canceled?.state).toBe("cancelled");
    expect(replay).toEqual(canceled);
    await expect(sends[0]?.beforeStart()).rejects.toMatchObject({ name: "AbortError" });
    await settle();
    await vi.waitFor(async () =>
      expect((await scheduler.get({ threadId: "thread-1", id: added.id }))?.state).toBe(
        "cancelled",
      ),
    );
    await scheduler.stop();
  });

  it.each([
    ["deleted", new DelegationControlError("THREAD_NOT_FOUND", "Thread disappeared")],
    ["archived", new DelegationControlError("FORBIDDEN", "Thread is archived", { archived: true })],
    [
      "read-only",
      new DelegationControlError("DELEGATION_FAILED", "Thread is read-only", { readOnly: true }),
    ],
  ])("ends a plan whose target became %s", async (_name, error) => {
    const scheduler = new ThreadScheduler({
      directory: await root(),
      target: async (threadId) => ({ threadId, kind: "external" }),
      send: async () => {
        throw error;
      },
    });
    try {
      await scheduler.start();
      const plan = await scheduler.add(
        {
          threadId: "thread-1",
          trigger: { kind: "delay", delayMs: 100 },
          message: "message",
        },
        "local-cli",
      );
      const address = { threadId: plan.threadId, id: plan.id };
      await vi.advanceTimersByTimeAsync(100);
      await vi.waitFor(async () =>
        expect(await scheduler.get(address)).toMatchObject({
          state: "failed",
          lastRun: { outcome: "rejected" },
          lastError: { code: error.code },
        }),
      );
    } finally {
      await scheduler.stop();
    }
  });

  it("retries a definitive busy rejection with durable exponential backoff and one run ID", async () => {
    const receipts: string[] = [];
    const scheduler = new ThreadScheduler({
      directory: await root(),
      target: async (threadId) => ({ threadId, kind: "native" }),
      send: async (input) => {
        await input.beforeStart();
        receipts.push(input.message);
        if (receipts.length < 3) throw new DelegationControlError("THREAD_BUSY", "Busy");
        return { turnId: "accepted" };
      },
    });
    try {
      await scheduler.start();
      const plan = await scheduler.add(
        {
          threadId: "thread-1",
          trigger: { kind: "delay", delayMs: 100 },
          message: "body",
        },
        "local-cli",
      );
      const address = { threadId: plan.threadId, id: plan.id };
      await vi.advanceTimersByTimeAsync(100);
      for (const [index, delay] of [2000, 4000].entries()) {
        const attempt = index + 1;
        let planAtRetry: StoredThreadSchedule | undefined;
        await vi.waitFor(async () => {
          planAtRetry = await scheduler.get(address);
          expect(planAtRetry?.pending).toMatchObject({ phase: "queued", attempt });
        });
        const retry = Date.parse(planAtRetry?.pending?.nextAttemptAt ?? "");
        expect(retry - Date.parse(planAtRetry?.updatedAt ?? "")).toBe(delay);
        await vi.advanceTimersByTimeAsync(Math.max(0, retry - Date.now() - 1));
        expect(receipts).toHaveLength(attempt);
        await vi.advanceTimersByTimeAsync(1);
      }
      await vi.waitFor(async () =>
        expect(await scheduler.get(address)).toMatchObject({
          state: "completed",
          successfulRuns: 1,
          lastRun: { turnId: "accepted" },
        }),
      );
      expect(receipts).toHaveLength(3);
      expect(new Set(receipts).size).toBe(1);
    } finally {
      await scheduler.stop();
    }
  });

  it("continues new Cron periods after unknown outcomes and disables the third consecutive one", async () => {
    const receipts: string[] = [];
    const scheduler = new ThreadScheduler({
      directory: await root(),
      target: async (threadId) => ({ threadId, kind: "external" }),
      send: async (input) => {
        await input.beforeStart();
        receipts.push(input.message);
        throw new Error("Lost response after submission");
      },
    });
    try {
      await scheduler.start();
      const plan = await scheduler.add(
        {
          threadId: "thread-1",
          trigger: { kind: "cron", expression: "* * * * *", timeZone: "UTC" },
          message: "body",
        },
        "local-cli",
      );
      const address = { threadId: plan.threadId, id: plan.id };
      for (let minute = 1; minute <= 3; minute++) {
        await vi.advanceTimersByTimeAsync(Date.UTC(2026, 0, 1, 0, minute) - Date.now());
        await vi.waitFor(async () =>
          expect(await scheduler.get(address)).toMatchObject({
            state: minute === 3 ? "failed" : "active",
            consecutiveUnknown: minute,
            lastRun: { outcome: "unknown" },
            lastError: { code: "OUTCOME_UNKNOWN" },
          }),
        );
        expect(receipts).toHaveLength(minute);
      }
      await vi.advanceTimersByTimeAsync(120_000);
      expect(receipts).toHaveLength(3);
      expect(new Set(receipts).size).toBe(3);
    } finally {
      await scheduler.stop();
    }
  });

  it("keeps the durable Cron cursor on a wall clock rollback", async () => {
    const receipts: string[] = [];
    const scheduler = new ThreadScheduler({
      directory: await root(),
      target: async (threadId) => ({ threadId, kind: "native" }),
      send: async (input) => {
        await input.beforeStart();
        receipts.push(input.message);
        return { turnId: `turn-${receipts.length}` };
      },
    });
    try {
      await scheduler.start();
      const plan = await scheduler.add(
        {
          threadId: "thread-1",
          trigger: { kind: "cron", expression: "* * * * *", timeZone: "UTC" },
          message: "body",
        },
        "local-cli",
      );
      const address = { threadId: plan.threadId, id: plan.id };
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(async () => expect((await scheduler.get(address))?.successfulRuns).toBe(1));
      vi.setSystemTime(Date.UTC(2026, 0, 1));
      await vi.advanceTimersByTimeAsync(90_000);
      expect(receipts).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.waitFor(async () => expect((await scheduler.get(address))?.successfulRuns).toBe(2));
      expect(new Set(receipts).size).toBe(2);
    } finally {
      await scheduler.stop();
    }
  });

  it("skips a late cron slot and never arms a timer beyond thirty seconds", async () => {
    const directory = path.join(await root(), "schedules");
    const delays: number[] = [];
    const setTimeoutHook = (callback: () => void, delay: number) => {
      delays.push(delay);
      return globalThis.setTimeout(callback, delay);
    };
    const scheduler = new ThreadScheduler({
      directory,
      target: async (threadId) => ({ threadId, kind: "native" }),
      send: async () => ({ turnId: "turn-1" }),
      setTimeout: setTimeoutHook,
      clearTimeout: globalThis.clearTimeout,
    });
    await scheduler.start();
    const late = await scheduler.add(
      {
        threadId: "thread-1",
        trigger: { kind: "cron", expression: "* * * * *", timeZone: "UTC" },
        misfire: "skip",
        message: "late",
      },
      "owner-1",
    );
    expect(delays.every((delay) => delay <= 30_000)).toBe(true);
    vi.setSystemTime(Date.UTC(2026, 0, 1, 0, 2, 0));
    await vi.advanceTimersByTimeAsync(120_000);
    await vi.waitFor(async () =>
      expect(await scheduler.get({ threadId: "thread-1", id: late.id })).toMatchObject({
        state: "active",
        lastRun: { outcome: "skipped" },
      }),
    );
    await scheduler.stop();
  });

  it.each(["delay", "cron"])("recovers an unconfirmed %s with one run as unknown", async (kind) => {
    const directory = path.join(await root(), "schedules");
    const store = new ThreadScheduleStore(directory);
    await store.save({
      id: "crashed",
      threadId: "thread-1",
      owner: "owner-1",
      target: { kind: "native" },
      trigger:
        kind === "delay"
          ? { kind: "delay", delayMs: 1 }
          : { kind: "cron", expression: "* * * * *", timeZone: "UTC" },
      maxRuns: 1,
      message: "already sent?",
      misfire: "fire-once",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      state: "active",
      nextAt: "2026-01-01T00:00:01.000Z",
      successfulRuns: 0,
      consecutiveUnknown: 0,
      pending: {
        phase: "dispatching",
        runId: "run-1",
        scheduledAt: "2026-01-01T00:00:01.000Z",
        attempt: 0,
        firstAttemptAt: "2026-01-01T00:00:01.000Z",
        nextAttemptAt: "2026-01-01T00:00:01.000Z",
        markedAt: "2026-01-01T00:00:01.000Z",
      },
    });
    let sends = 0;
    const scheduler = new ThreadScheduler({
      directory,
      target: async (threadId) => ({ threadId, kind: "native" }),
      send: async () => {
        sends += 1;
        return { turnId: "unexpected" };
      },
    });
    await scheduler.start();
    await vi.waitFor(async () => {
      expect(await scheduler.get({ threadId: "thread-1", id: "crashed" })).toMatchObject({
        state: "failed",
        lastRun: { outcome: "unknown" },
        lastError: { code: "OUTCOME_UNKNOWN" },
      });
    });
    expect(sends).toBe(0);
    await scheduler.stop();
  });

  it("resumes a queued run after restart and does not replay its persisted receipt", async () => {
    const directory = await root();
    const store = new ThreadScheduleStore(directory);
    const threadId = "thread-1";
    const id = "queued-restart";
    const scheduledAt = new Date(Date.now()).toISOString();
    await store.save({
      id,
      threadId,
      owner: "local-cli",
      target: { kind: "native" },
      trigger: { kind: "delay", delayMs: 100 },
      message: "body",
      misfire: "fire-once",
      createdAt: scheduledAt,
      updatedAt: scheduledAt,
      nextAt: scheduledAt,
      state: "active",
      successfulRuns: 0,
      consecutiveUnknown: 0,
      pending: {
        phase: "queued",
        runId: "persisted-run",
        scheduledAt,
        attempt: 1,
        firstAttemptAt: scheduledAt,
        nextAttemptAt: scheduledAt,
      },
    });
    const messages: string[] = [];
    const options = {
      directory,
      target: async (targetThread: string) => ({ threadId: targetThread, kind: "native" as const }),
      send: async (input: ScheduleSendInput) => {
        await input.beforeStart();
        messages.push(input.message);
        return { turnId: "accepted-turn" };
      },
    };
    const first = new ThreadScheduler(options);
    const restarted = new ThreadScheduler(options);
    try {
      await first.start();
      await vi.waitFor(async () =>
        expect(await first.get({ threadId, id })).toMatchObject({
          state: "completed",
          lastRun: { runId: "persisted-run", outcome: "accepted", turnId: "accepted-turn" },
        }),
      );
      await first.stop();
      await restarted.start();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(await restarted.get({ threadId, id })).toMatchObject({
        state: "completed",
        successfulRuns: 1,
      });
      expect(messages).toHaveLength(1);
      expect(messages[0]).toContain("runId=persisted-run");
    } finally {
      await first.stop();
      await restarted.stop();
    }
  });

  it("rejects past times, malformed dates, and Cron schedules with no future occurrence", async () => {
    const scheduler = new ThreadScheduler({
      directory: await root(),
      target: async () => {
        throw new Error("Invalid requests should never locate a Thread");
      },
      send: async () => ({ turnId: "unexpected" }),
    });
    try {
      await scheduler.start();
      const input = { threadId: "thread-1", message: "body" };
      for (const at of ["2025-12-31T23:59:59Z", "2026-02-30T09:00:00Z", "2026-01-01T09:00:00"]) {
        await expect(
          scheduler.add({ ...input, trigger: { kind: "at", at } }, "local-cli"),
        ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      }
      await expect(
        scheduler.add(
          {
            ...input,
            trigger: { kind: "cron", expression: "0 0 30 2 *", timeZone: "UTC" },
          },
          "local-cli",
        ),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      expect(await scheduler.list({ threadId: input.threadId })).toEqual({ schedules: [] });
    } finally {
      await scheduler.stop();
    }
  });
});
