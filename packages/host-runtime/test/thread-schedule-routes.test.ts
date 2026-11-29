import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";

import { describe, expect, it, vi } from "vitest";

import { boundDelegationToken } from "../src/bearer-token.js";
import {
  startDelegationControlServer,
  type ScheduleApi,
} from "../src/delegation-control-server.js";
import { externalClientRouter } from "../src/external-client-routes.js";
import { runDelegationCli } from "../src/delegation-cli.js";
import { ThreadScheduler } from "../src/thread-scheduler.js";
import {
  DELEGATION_RUNTIME_ENDPOINT_ENV,
  DELEGATION_RUNTIME_TOKEN_ENV,
  DELEGATION_THREAD_ID_ENV,
  NATIVE_CODEX_THREAD_ID_ENV,
} from "../src/delegation-types.js";

const token = "schedule-test-token";

function api(): ScheduleApi {
  return {
    add: vi.fn(async (input, owner) => ({ id: "schedule-1", ...input, owner })),
    list: vi.fn(async (input) => ({
      schedules: [
        {
          id: "schedule-1",
          threadId: input.threadId,
          state: "active" as const,
          trigger: { kind: "delay" as const, delayMs: 1_000 },
          misfire: "fire-once" as const,
          nextAt: "2026-12-01T09:00:00.000Z",
          successfulRuns: 0,
          consecutiveUnknown: 0,
        },
      ],
    })),
    get: vi.fn(async (input) => input),
    cancel: vi.fn(async (input) => ({ ...input, cancelled: true })),
  };
}

function controlApi() {
  return {
    listHarnesses: vi.fn(),
    inspect: vi.fn(),
    start: vi.fn(),
    send: vi.fn(),
    cancel: vi.fn(),
    answer: vi.fn(),
    read: vi.fn(),
    wait: vi.fn(),
    list: vi.fn(),
  };
}

function authorized(body: unknown, bearer = token): RequestInit {
  return {
    method: "POST",
    headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

describe("thread schedule control routes", () => {
  it("returns the real scheduler list through the HTTP envelope", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "codexhost-schedule-route-"));
    const scheduler = new ThreadScheduler({
      directory,
      target: async (threadId) => ({ threadId, kind: "native" }),
      send: async () => ({ turnId: "unused" }),
      now: () => Date.parse("2026-01-01T00:00:00.000Z"),
    });
    await scheduler.start();
    const server = await startDelegationControlServer({
      token,
      api: controlApi(),
      scheduleApi: scheduler,
    });
    try {
      const empty = await fetch(
        `${server.endpoint}/v1/schedule/list`,
        authorized({ threadId: "thread-1" }),
      );
      expect(empty.status).toBe(200);
      expect(await empty.json()).toEqual({ schedules: [] });

      const added = await scheduler.add(
        {
          threadId: "thread-1",
          trigger: { kind: "delay", delayMs: 60_000 },
          message: "run later",
        },
        "host",
      );
      const listed = await fetch(
        `${server.endpoint}/v1/schedule/list`,
        authorized({ threadId: "thread-1" }),
      );
      expect(await listed.json()).toEqual({
        schedules: [
          expect.objectContaining({
            id: added.id,
            threadId: "thread-1",
            state: "active",
            trigger: { kind: "delay", delayMs: 60_000 },
          }),
        ],
      });
    } finally {
      await server.close();
      await scheduler.stop();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("dispatches schedule routes and passes stable owners", async () => {
    const schedule = api();
    const server = await startDelegationControlServer({
      token,
      api: controlApi(),
      scheduleApi: schedule,
    });
    try {
      const response = await fetch(
        `${server.endpoint}/v1/schedule/add`,
        authorized({
          threadId: "thread-1",
          trigger: { kind: "delay", delayMs: 1_000 },
          message: "run",
        }),
      );
      expect(response.status).toBe(200);
      expect(schedule.add).toHaveBeenCalledWith(
        {
          threadId: "thread-1",
          trigger: { kind: "delay", delayMs: 1_000 },
          message: "run",
        },
        "host",
      );
      const list = await fetch(
        `${server.endpoint}/v1/schedule/list`,
        authorized({ threadId: "thread-1" }),
      );
      expect(await list.json()).toMatchObject({
        schedules: [{ id: "schedule-1", threadId: "thread-1", state: "active" }],
      });
    } finally {
      await server.close();
    }
  });

  it("restricts bound tokens to their verified Thread and rejects caller spoofing", async () => {
    const schedule = api();
    const server = await startDelegationControlServer({
      token,
      api: controlApi(),
      scheduleApi: schedule,
    });
    try {
      const bound = boundDelegationToken(token, "thread-1");
      const accepted = await fetch(
        `${server.endpoint}/v1/schedule/add`,
        authorized(
          {
            threadId: "thread-1",
            trigger: { kind: "at", at: "2026-12-01T09:00:00.000Z" },
            message: "run",
          },
          bound,
        ),
      );
      expect(accepted.status).toBe(200);
      expect(schedule.add).toHaveBeenCalledWith(expect.anything(), "bound:thread-1");

      const mismatch = await fetch(
        `${server.endpoint}/v1/schedule/list`,
        authorized({ threadId: "thread-2" }, bound),
      );
      expect(mismatch.status).toBe(400);
      expect(await mismatch.json()).toMatchObject({ error: { code: "FORBIDDEN" } });

      const spoof = await fetch(
        `${server.endpoint}/v1/schedule/list`,
        authorized(
          {
            threadId: "thread-1",
            callerThreadId: "thread-2",
          },
          bound,
        ),
      );
      expect(spoof.status).toBe(400);
      expect(await spoof.json()).toMatchObject({ error: { code: "INVALID_ARGUMENT" } });
    } finally {
      await server.close();
    }
  });

  it("returns UNSUPPORTED when an older Host has no schedule API", async () => {
    const server = await startDelegationControlServer({ token, api: controlApi() });
    try {
      const response = await fetch(
        `${server.endpoint}/v1/schedule/list`,
        authorized({ threadId: "thread-1" }),
      );
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: "UNSUPPORTED" } });
    } finally {
      await server.close();
    }
  });

  it("turns missing get and cancel results into typed errors", async () => {
    const schedule: ScheduleApi = {
      add: vi.fn(),
      list: vi.fn(),
      get: vi.fn(async () => undefined),
      cancel: vi.fn(async () => undefined),
    };
    const server = await startDelegationControlServer({
      token,
      api: controlApi(),
      scheduleApi: schedule,
    });
    try {
      for (const command of ["get", "cancel"]) {
        const response = await fetch(
          `${server.endpoint}/v1/schedule/${command}`,
          authorized({ threadId: "thread-1", id: "missing" }),
        );
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({
          error: { code: "INVALID_ARGUMENT", details: { scheduleCode: "SCHEDULE_NOT_FOUND" } },
        });
      }
    } finally {
      await server.close();
    }
  });

  it("enforces the exact UTF-8 message byte limit over HTTP", async () => {
    const schedule = api();
    const server = await startDelegationControlServer({
      token,
      api: controlApi(),
      scheduleApi: schedule,
    });
    try {
      const accepted = await fetch(
        `${server.endpoint}/v1/schedule/add`,
        authorized({
          threadId: "thread-1",
          trigger: { kind: "delay", delayMs: 1 },
          message: "a".repeat(256 * 1024),
        }),
      );
      expect(accepted.status).toBe(200);
      const rejected = await fetch(
        `${server.endpoint}/v1/schedule/add`,
        authorized({
          threadId: "thread-1",
          trigger: { kind: "delay", delayMs: 1 },
          message: "a".repeat(256 * 1024 + 1),
        }),
      );
      expect(rejected.status).toBe(400);
      expect(await rejected.json()).toMatchObject({ error: { code: "INVALID_ARGUMENT" } });
    } finally {
      await server.close();
    }
  });
});

describe("external schedule route authorization", () => {
  it("denies named clients, including dispatch scope and caller spoofing", async () => {
    const schedule = api();
    const router = externalClientRouter({ api: controlApi(), scheduleApi: schedule });
    const call = { client: "named-client", scope: "dispatch" } as Parameters<typeof router>[0];
    await expect(
      router(call, "/v1/schedule/add", {
        threadId: "thread-1",
        callerThreadId: "thread-2",
        trigger: { kind: "delay", delayMs: 1 },
        message: "run",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(schedule.add).not.toHaveBeenCalled();
  });

  it("allows only the reserved local CLI identity", async () => {
    const schedule = api();
    const router = externalClientRouter({ api: controlApi(), scheduleApi: schedule });
    const call = { client: "local-cli", scope: "dispatch" } as Parameters<typeof router>[0];
    await router(call, "/v1/schedule/add", {
      threadId: "thread-1",
      trigger: { kind: "delay", delayMs: 1 },
      message: "run",
    });
    expect(schedule.add).toHaveBeenCalledWith(expect.anything(), "local-cli");
  });
});

describe("schedule CLI", () => {
  const hostEnvironment = {
    [DELEGATION_RUNTIME_ENDPOINT_ENV]: "http://127.0.0.1:4321",
    [DELEGATION_RUNTIME_TOKEN_ENV]: token,
  };

  it.each(["\n", "\r\n"])(
    "uses Host Thread env vars and preserves stdin ending %j",
    async (ending) => {
      const fetchImpl = vi.fn<typeof fetch>(async () => new Response("{}"));
      const output = new PassThrough();
      await expect(
        runDelegationCli({
          arguments: [
            "thread",
            "schedule",
            "add",
            "--in",
            "15m",
            "--message-file",
            "-",
            "--format",
            "compact",
          ],
          environment: {
            ...hostEnvironment,
            [DELEGATION_THREAD_ID_ENV]: "host-thread",
            [NATIVE_CODEX_THREAD_ID_ENV]: "native-thread",
          },
          stdin: Readable.from([`run${ending}`]),
          output,
          fetchImpl,
        }),
      ).resolves.toBe(0);
      expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body))).toEqual({
        threadId: "host-thread",
        trigger: { kind: "delay", delayMs: 900_000 },
        message: `run${ending}`,
      });
    },
  );

  it.each(["json", "compact", "text"])("prints schedule output in %s format", async (format) => {
    const summary = { id: "plan", threadId: "native-thread", state: "active" };
    const body = { ...summary, message: "long scheduled body" };
    const output = new PassThrough();
    await expect(
      runDelegationCli({
        arguments: ["thread", "schedule", "get", "plan", "--format", format],
        environment: { ...hostEnvironment, [NATIVE_CODEX_THREAD_ID_ENV]: "native-thread" },
        output,
        fetchImpl: async () => Response.json(body),
      }),
    ).resolves.toBe(0);
    const stdout = String(output.read());
    if (format === "text") {
      expect(stdout).toContain("id: plan");
      expect(stdout).toContain("state: active");
    } else {
      expect(JSON.parse(stdout)).toEqual(format === "compact" ? summary : body);
    }
  });

  it.each(["json", "compact", "text"])(
    "prints real HTTP schedule lists in %s for empty and populated Threads",
    async (format) => {
      const directory = await mkdtemp(path.join(tmpdir(), "codexhost-schedule-list-"));
      const threadId = "native-thread";
      const scheduler = new ThreadScheduler({
        directory,
        target: async (id) => ({ threadId: id, kind: "native" }),
        send: async () => {
          throw new Error("The plans in this test are in the future");
        },
        now: () => Date.UTC(2026, 0, 1),
      });
      await scheduler.start();
      const server = await startDelegationControlServer({
        token,
        api: controlApi(),
        scheduleApi: scheduler,
      });
      const list = async () => {
        const output = new PassThrough();
        await expect(
          runDelegationCli({
            arguments: ["thread", "schedule", "list", "--format", format],
            environment: {
              [DELEGATION_RUNTIME_ENDPOINT_ENV]: server.endpoint,
              [DELEGATION_RUNTIME_TOKEN_ENV]: token,
              [NATIVE_CODEX_THREAD_ID_ENV]: threadId,
            },
            output,
          }),
        ).resolves.toBe(0);
        return String(output.read());
      };
      try {
        const empty = await list();
        if (format === "text") expect(empty).toBe("No schedules.\n");
        else expect(JSON.parse(empty)).toEqual({ schedules: [] });
        const first = await scheduler.add(
          {
            threadId,
            label: "morning",
            message: "private scheduled text",
            trigger: { kind: "cron", expression: "0 9 * * *", timeZone: "UTC" },
          },
          "host",
        );
        const second = await scheduler.add(
          {
            threadId,
            label: "later",
            message: "private scheduled text",
            trigger: { kind: "delay", delayMs: 120_000 },
          },
          "host",
        );
        const stdout = await list();
        expect(stdout).not.toContain("private scheduled text");
        if (format === "text") {
          const lines = stdout.trimEnd().split("\n");
          expect(lines).toHaveLength(2);
          expect(lines.find((line) => line.includes(first.id))).toContain("trigger.kind: cron");
          expect(lines.find((line) => line.includes(second.id))).toContain("trigger.kind: delay");
          expect(stdout).not.toMatch(/^[0-9]+\.id:/mu);
        } else {
          const result = JSON.parse(stdout) as { schedules: unknown[] };
          expect(result.schedules).toHaveLength(2);
          expect(result.schedules).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                id: first.id,
                threadId,
                label: "morning",
                state: "active",
              }),
              expect.objectContaining({ id: second.id, threadId, label: "later", state: "active" }),
            ]),
          );
        }
      } finally {
        await server.close();
        await scheduler.stop();
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it("enforces the stdin byte limit before making an HTTP call", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({}));
    const diagnosticOutput = new PassThrough();
    for (const bytes of [256 * 1024, 256 * 1024 + 1]) {
      await expect(
        runDelegationCli({
          arguments: [
            "thread",
            "schedule",
            "add",
            "--thread",
            "thread-1",
            "--delay",
            "1s",
            "--message-file",
            "-",
          ],
          environment: hostEnvironment,
          stdin: Readable.from([Buffer.alloc(bytes, 97)]),
          output: new PassThrough(),
          diagnosticOutput,
          fetchImpl,
        }),
      ).resolves.toBe(bytes <= 256 * 1024 ? 0 : 1);
    }
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("requires explicit --thread for local external credentials even when env IDs exist", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response("{}"));
    const diagnosticOutput = new PassThrough();
    await expect(
      runDelegationCli({
        arguments: ["thread", "schedule", "list"],
        environment: {
          CODEXHOST_DATA_DIR: "C:/missing",
          [DELEGATION_THREAD_ID_ENV]: "spoofed",
        },
        diagnosticOutput,
        fetchImpl,
      }),
    ).resolves.toBe(1);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
