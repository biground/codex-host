import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ThreadScheduleStore,
  THREAD_SCHEDULE_FORMAT_VERSION,
  type StoredThreadSchedule,
} from "../src/thread-schedule-store.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

function plan(id: string, patch: Partial<StoredThreadSchedule> = {}): StoredThreadSchedule {
  return {
    id,
    threadId: "thread-1",
    owner: "owner-1",
    target: { kind: "external", harnessId: "fixture" },
    trigger: { kind: "delay", delayMs: 1_000 },
    message: "hello",
    misfire: "fire-once",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    state: "active",
    nextAt: "2026-01-01T00:00:01.000Z",
    successfulRuns: 0,
    consecutiveUnknown: 0,
    ...patch,
  };
}

async function directory(): Promise<string> {
  const value = await mkdtemp(path.join(tmpdir(), "codexhost-schedule-store-"));
  directories.push(value);
  return value;
}

describe("ThreadScheduleStore", () => {
  it("serializes plan mutations and publishes a synced versioned record", async () => {
    const root = await directory();
    const store = new ThreadScheduleStore(path.join(root, "schedules"));
    const first = plan("first");
    const second = plan("second", { message: "second" });

    await Promise.all([store.save(first), store.save(second)]);

    expect(await store.list()).toEqual(expect.arrayContaining([first, second]));
    const raw = JSON.parse(await readFile(path.join(root, "schedules", "first.json"), "utf8"));
    expect(raw).toMatchObject({ formatVersion: THREAD_SCHEDULE_FORMAT_VERSION, plan: first });
    expect(await readdir(path.join(root, "schedules"))).toEqual(
      expect.arrayContaining(["first.json", "second.json"]),
    );
  });

  it("sets aside corrupt records without losing valid plans", async () => {
    const root = await directory();
    const scheduleDirectory = path.join(root, "schedules");
    await mkdir(scheduleDirectory, { recursive: true });
    await writeFile(path.join(scheduleDirectory, "broken.json"), "not json");
    const diagnose = vi.fn();
    const store = new ThreadScheduleStore(scheduleDirectory, { diagnose });
    await store.save(plan("valid"));

    const restarted = new ThreadScheduleStore(scheduleDirectory, { diagnose });
    expect(await restarted.list()).toEqual([plan("valid")]);
    expect(await readdir(scheduleDirectory)).toEqual(expect.arrayContaining(["valid.json"]));
    expect(
      (await readdir(scheduleDirectory)).some((name) => name.startsWith("broken.json.corrupt-")),
    ).toBe(true);
    expect(diagnose).toHaveBeenCalled();
  });

  it("quarantines JSON records with malformed state fields", async () => {
    const root = await directory();
    const scheduleDirectory = path.join(root, "schedules");
    await mkdir(scheduleDirectory, { recursive: true });
    await writeFile(
      path.join(scheduleDirectory, "malformed.json"),
      JSON.stringify({
        formatVersion: THREAD_SCHEDULE_FORMAT_VERSION,
        plan: {
          ...plan("malformed"),
          target: { kind: "native" },
          pending: {
            phase: "dispatching",
            runId: "run-1",
            scheduledAt: "not-a-date",
            attempt: 0,
            firstAttemptAt: "2026-01-01T00:00:00.000Z",
            nextAttemptAt: "2026-01-01T00:00:00.000Z",
          },
        },
      }),
    );
    const diagnose = vi.fn();
    const store = new ThreadScheduleStore(scheduleDirectory, { diagnose });
    await expect(store.list()).resolves.toEqual([]);
    expect(diagnose).toHaveBeenCalled();
    expect(
      (await readdir(scheduleDirectory)).some((name) => name.startsWith("malformed.json.corrupt-")),
    ).toBe(true);
  });

  it("keeps unsupported integer format versions for a future reader", async () => {
    const root = await directory();
    const scheduleDirectory = path.join(root, "schedules");
    await mkdir(scheduleDirectory, { recursive: true });
    const currentRaw = `${JSON.stringify({
      formatVersion: THREAD_SCHEDULE_FORMAT_VERSION,
      plan: plan("current"),
    })}\n`;
    const futureRaw = `${JSON.stringify({
      formatVersion: THREAD_SCHEDULE_FORMAT_VERSION + 1,
      plan: plan("future"),
    })}\n`;
    await writeFile(path.join(scheduleDirectory, "current.json"), currentRaw);
    const futurePath = path.join(scheduleDirectory, "future.json");
    await writeFile(futurePath, futureRaw);
    const diagnose = vi.fn();

    const store = new ThreadScheduleStore(scheduleDirectory, { diagnose });

    await expect(store.list()).resolves.toEqual([plan("current")]);
    expect(await readFile(futurePath, "utf8")).toBe(futureRaw);
    expect(await readdir(scheduleDirectory)).toEqual(
      expect.arrayContaining(["current.json", "future.json"]),
    );
    expect(diagnose).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("unsupported schedule format") }),
    );
    await expect(store.save(plan("future", { message: "replacement" }))).rejects.toThrow(
      "reserved by an unsupported format version",
    );
    expect(await readFile(futurePath, "utf8")).toBe(futureRaw);
  });

  it("applies a transaction from the latest persisted plan", async () => {
    const root = await directory();
    const scheduleDirectory = path.join(root, "schedules");
    const store = new ThreadScheduleStore(scheduleDirectory);
    await store.save(plan("one"));

    await store.transaction("one", (current) => {
      if (!current) throw new Error("plan missing");
      return {
        value: current.message,
        plan: { ...current, message: "changed", updatedAt: "2026-01-01T00:00:02.000Z" },
      };
    });

    expect((await store.get("one"))?.message).toBe("changed");
  });

  it("keeps the visible state and cleans the temporary file if rename fails", async () => {
    const directoryPath = await directory();
    const store = new ThreadScheduleStore(directoryPath);
    await store.save(plan("valid"));
    await mkdir(path.join(directoryPath, "blocked.json"));
    await expect(store.save(plan("blocked"))).rejects.toThrow();
    expect(await store.list()).toEqual([plan("valid")]);
    expect((await readdir(directoryPath)).sort()).toEqual(["blocked.json", "valid.json"]);
  });
});
