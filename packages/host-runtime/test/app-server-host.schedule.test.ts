import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import {
  encodeHarnessPluginRoute,
  harnessIdSchema,
  hostThreadIdSchema,
  IDLE_RELEASE_SETTINGS_METHOD,
  LOADED_SESSIONS_METHOD,
} from "@codexhost/shared-contracts";
import { FakeHarnessSession } from "@codexhost/harness-adapter/testing";
import { MappingStore } from "@codexhost/mapping-store";
import { DelegationControlRegistry } from "../src/delegation-control-registry.js";
import { OfficialRuntimeScope } from "../src/codex-runtime/official-runtime-scope.js";
import type { OfficialAppServerExit } from "../src/official-app-server-connection.js";
import { ThreadScheduler } from "../src/thread-scheduler.js";
import type { ScheduleSendInput } from "../src/thread-scheduler.js";
import {
  closeFixture,
  completePiTurn,
  createFixture,
  JsonLineCollector,
  method,
  requestId,
  requiredMessageId,
  startExternalThread,
  startPiThread,
  startPiTurn,
  turnEvent,
  writeRequest,
} from "./app-server-host-fixture.js";
import { createHarnessAdapter } from "./fixtures/shared-host-plugin.js";

function schedulerFor(
  directory: string,
  registry: DelegationControlRegistry,
  send = (input: ScheduleSendInput) => registry.sendScheduled(input),
) {
  return new ThreadScheduler({
    directory: path.join(directory, "schedules"),
    target: (threadId) => registry.scheduleTarget(threadId),
    send,
  });
}

function requireValue<T>(value: T | undefined | null): T {
  if (value == null) throw new Error("Missing fixture value");
  return value;
}

it("initializes the native owner, confirms the target and marks just before turn/start", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "codexhost-schedule-native-"));
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const closed = Promise.withResolvers<OfficialAppServerExit>();
  const requests = new JsonLineCollector(stdin);
  const observed: string[] = [];
  let archived = true;
  const threadId = "native-schedule-target";
  stdin.on("data", () => {
    for (const request of requests.messages.splice(0)) {
      if (request.id === undefined) continue;
      observed.push(String(request.method));
      const thread = { id: threadId, archived, status: { type: "idle" }, turns: [] };
      const result =
        request.method === "initialize"
          ? { userAgent: "fixture" }
          : request.method === "turn/start"
            ? { turn: { id: "scheduled-native-turn" } }
            : { thread };
      stdout.write(`${JSON.stringify({ id: request.id, result })}\n`);
    }
  });
  const close = () => {
    stdout.end();
    closed.resolve({ code: 0, signal: null });
  };
  const scope = new OfficialRuntimeScope({
    permanentHome: directory,
    diagnosticOutput: stderr,
    createBackend: () => ({
      closed: closed.promise,
      start: async () => undefined,
      connect: async () => ({ stdin, stdout, stderr, closed: closed.promise, close }),
      stop: async () => close(),
    }),
  });
  const registry = new DelegationControlRegistry();
  const mappingStore = new MappingStore({ directory });
  await mappingStore.initialize();
  const fixture = createFixture({
    externalOnly: true,
    mappingStoreDirectory: directory,
    mappingStore,
    officialRuntimeScope: scope,
    onDelegationApi: (api) => registry.register(api, { harnessCatalog: true }),
  });
  try {
    await expect(registry.scheduleTarget(threadId)).rejects.toMatchObject({
      details: { archived: true },
    });
    expect(observed).toContain("initialize");
    archived = false;
    const target = await registry.scheduleTarget(threadId);
    expect(target).toEqual({ kind: "native", threadId });
    await expect(
      registry.sendScheduled({
        target,
        message: "native scheduled message",
        signal: new AbortController().signal,
        beforeStart: async () => {
          observed.push("durable marker");
        },
      }),
    ).resolves.toMatchObject({ turnId: "scheduled-native-turn" });
    expect(observed.slice(-3)).toEqual(["thread/resume", "durable marker", "turn/start"]);
  } finally {
    registry.close();
    await closeFixture(fixture);
    await scope.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it("uses the shared catalog to deliver to the same native Session after idle release", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "codexhost-schedule-integration-"));
  vi.useFakeTimers({
    toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"],
  });
  const registry = new DelegationControlRegistry();
  const fixture = createFixture({
    mappingStoreDirectory: directory,
    onDelegationApi: (api) => registry.register(api, { harnessCatalog: true }),
  });
  const scheduler = schedulerFor(directory, registry);
  try {
    await scheduler.start();
    const threadId = await startPiThread(fixture);
    const firstTurn = await completePiTurn(fixture, threadId, 2);
    const source = requireValue(fixture.adapter.sessions[0]);
    const nativeRef = requireValue(source.initialState.nativeRef);
    const snapshot = await source.readSnapshot();
    if (!snapshot.ok) throw new Error(snapshot.error.message);
    const close = vi.spyOn(source, "close");
    const open = fixture.adapter.open.bind(fixture.adapter);
    let resumed: FakeHarnessSession | undefined;
    vi.spyOn(fixture.adapter, "open").mockImplementation(async (input) => {
      if (input.kind !== "resume") return open(input);
      resumed = new FakeHarnessSession(
        fixture.adapter.harnessId,
        fixture.adapter.catalog,
        undefined,
        input.nativeRef,
        snapshot.value,
      );
      return { ok: true, value: resumed };
    });
    writeRequest(fixture.desktopInput, {
      id: 800,
      method: IDLE_RELEASE_SETTINGS_METHOD,
      params: { enabled: true, timeoutMinutes: 5 },
    });
    await fixture.collector.waitFor((message) => requestId(message, 800));
    const plan = await scheduler.add(
      { threadId, trigger: { kind: "delay", delayMs: 7 * 60_000 }, message: "scheduled body\n" },
      "local-cli",
    );
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    writeRequest(fixture.desktopInput, { id: 801, method: LOADED_SESSIONS_METHOD, params: {} });
    expect(await fixture.collector.waitFor((message) => requestId(message, 801))).toMatchObject({
      result: [],
    });
    expect(await registry.scheduleTarget(threadId)).toMatchObject({ threadId, kind: "external" });
    expect(resumed).toBeUndefined();
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(async () => {
      expect(await scheduler.get({ id: plan.id, threadId })).toMatchObject({
        state: "completed",
        lastRun: { outcome: "accepted" },
      });
    });
    const session = requireValue(resumed);
    expect(session.initialState.nativeRef).toEqual(nativeRef);
    const secondTurn = requireValue(
      (await scheduler.get({ id: plan.id, threadId }))?.lastRun?.turnId,
    );
    await fixture.collector.waitFor((message) => turnEvent(message, "turn/started", secondTurn));
    session.appendText("scheduled turn finished");
    session.succeedTurn();
    await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", secondTurn));
    const history = await registry.read({ threadId, view: "messages" });
    expect(history.threadId).toBe(threadId);
    expect(JSON.stringify(history)).toContain(firstTurn);
    expect(JSON.stringify(history)).toContain("[codexhost schedule]");
    expect(JSON.stringify(history)).toContain("scheduled body");
    expect(JSON.stringify(history)).toContain("scheduled turn finished");
  } finally {
    await scheduler.stop();
    registry.close();
    await closeFixture(fixture);
    await rm(directory, { recursive: true, force: true });
    vi.useRealTimers();
  }
});

it("retries a scheduled External Turn after invalidState and revives the Session", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "codexhost-schedule-invalid-state-"));
  vi.useFakeTimers({
    toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"],
  });
  const registry = new DelegationControlRegistry();
  const fixture = createFixture({
    mappingStoreDirectory: directory,
    onDelegationApi: (api) => registry.register(api, { harnessCatalog: true }),
  });
  const scheduler = schedulerFor(directory, registry);
  try {
    await scheduler.start();
    const threadId = await startPiThread(fixture);
    const session = requireValue(fixture.adapter.sessions[0]);
    const snapshot = await session.readSnapshot();
    if (!snapshot.ok) throw new Error(snapshot.error.message);
    let resumed: FakeHarnessSession | undefined;
    const open = fixture.adapter.open.bind(fixture.adapter);
    vi.spyOn(fixture.adapter, "open").mockImplementation(async (input) => {
      if (input.kind !== "resume") return open(input);
      resumed = new FakeHarnessSession(
        fixture.adapter.harnessId,
        fixture.adapter.catalog,
        undefined,
        input.nativeRef,
        snapshot.value,
      );
      return { ok: true, value: resumed };
    });
    session.rejectNextTurn({
      code: "invalidState",
      message: "Fixture Session is closed",
      retryable: false,
    });
    const plan = await scheduler.add(
      { threadId, trigger: { kind: "delay", delayMs: 1000 }, message: "recover closed Session" },
      "local-cli",
    );

    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(async () => {
      expect(await scheduler.get({ id: plan.id, threadId })).toMatchObject({
        state: "active",
        pending: { phase: "queued" },
        lastError: { code: "DELEGATION_FAILED", details: { notStarted: true } },
      });
    });

    await vi.advanceTimersByTimeAsync(2000);
    await vi.waitFor(() => expect(resumed).toBeDefined());
    await vi.waitFor(async () => {
      expect(await scheduler.get({ id: plan.id, threadId })).toMatchObject({
        state: "completed",
        lastRun: { outcome: "accepted" },
      });
    });
    const recovered = requireValue(resumed);
    const turnId = requireValue((await scheduler.get({ id: plan.id, threadId }))?.lastRun?.turnId);
    await fixture.collector.waitFor((message) => turnEvent(message, "turn/started", turnId));
    recovered.appendText("recovered scheduled turn");
    recovered.succeedTurn();
    await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));
  } finally {
    await scheduler.stop();
    registry.close();
    await closeFixture(fixture);
    await rm(directory, { recursive: true, force: true });
    vi.useRealTimers();
  }
});

it("restarts an isolated Host and recovers upcoming, missed and unconfirmed dispatches", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "codexhost-schedule-restart-"));
  vi.useFakeTimers({
    toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"],
  });
  vi.setSystemTime(Date.UTC(2026, 0, 1, 0, 0, 0));
  const harnessId = harnessIdSchema.parse("fixture");
  const model = encodeHarnessPluginRoute({ harnessId });
  const startHost = (holdDispatch = false) => {
    const registry = new DelegationControlRegistry();
    const adapter = createHarnessAdapter({
      environment: { CODEXHOST_DATA_DIR: directory },
      platform: process.platform,
      managedRemoteHost: false,
    });
    const fixture = createFixture({
      mappingStoreDirectory: directory,
      additionalAdapters: new Map([[harnessId, adapter]]),
      onDelegationApi: (api) => registry.register(api, { harnessCatalog: true }),
    });
    const dispatchReached = Promise.withResolvers<undefined>();
    const scheduler = schedulerFor(directory, registry, async (input) => {
      if (!holdDispatch || !input.message.endsWith("unconfirmed"))
        return registry.sendScheduled(input);
      await input.beforeStart();
      dispatchReached.resolve(undefined);
      return new Promise((_, reject) => {
        input.signal.addEventListener("abort", () => reject(input.signal.reason), { once: true });
      });
    });
    return {
      fixture,
      scheduler,
      dispatchReached: dispatchReached.promise,
      stop: async () => {
        await scheduler.stop();
        registry.close();
        await closeFixture(fixture);
      },
    };
  };
  let active = startHost(true);
  try {
    await active.scheduler.start();
    const threadId = await startExternalThread(active.fixture, model, 1, { cwd: directory });
    const first = await startPiTurn(active.fixture, threadId);
    await active.fixture.collector.waitFor((message) => turnEvent(message, "turn/started", first));
    await vi.advanceTimersByTimeAsync(500);
    await active.fixture.collector.waitFor((message) =>
      turnEvent(message, "turn/completed", first),
    );
    const savedThread = requireValue(
      await active.fixture.mappingStore.getThread(hostThreadIdSchema.parse(threadId)),
    );
    const add = (input: Parameters<ThreadScheduler["add"]>[0]) =>
      active.scheduler.add(input, "local-cli");
    const upcoming = await add({
      threadId,
      trigger: { kind: "at", at: "2026-01-01T00:03:55Z" },
      message: "upcoming",
    });
    const missed = await add({
      threadId,
      trigger: { kind: "cron", expression: "* * * * *", timeZone: "UTC" },
      maxRuns: 1,
      message: "backfill",
    });
    const skipped = await add({
      threadId,
      trigger: { kind: "cron", expression: "* * * * *", timeZone: "UTC" },
      misfire: "skip",
      message: "skip backlog",
    });
    const unconfirmed = await add({
      threadId,
      trigger: { kind: "delay", delayMs: 1000 },
      message: "unconfirmed",
    });
    await vi.advanceTimersByTimeAsync(1000);
    await active.dispatchReached;
    const recordPath = path.join(directory, "schedules", `${unconfirmed.id}.json`);
    // Retain the exact last synced state of a process lost at submission.
    const crashRecord = await readFile(recordPath);
    await active.stop();
    await writeFile(recordPath, crashRecord);
    vi.setSystemTime(Date.UTC(2026, 0, 1, 0, 3, 40));
    active = startHost();
    await active.scheduler.start();
    const get = (id: string) => active.scheduler.get({ threadId, id });
    await vi.waitFor(async () => {
      expect(await get(missed.id)).toMatchObject({ state: "completed", successfulRuns: 1 });
      expect(await get(skipped.id)).toMatchObject({
        state: "active",
        lastRun: { outcome: "skipped" },
      });
      expect(await get(unconfirmed.id)).toMatchObject({
        state: "failed",
        lastRun: { outcome: "unknown" },
        lastError: { code: "OUTCOME_UNKNOWN" },
      });
    });
    expect(await get(upcoming.id)).toMatchObject({ state: "active", successfulRuns: 0 });
    const backfillTurn = requireValue((await get(missed.id))?.lastRun?.turnId);
    await vi.advanceTimersByTimeAsync(600);
    await active.fixture.collector.waitFor((message) =>
      turnEvent(message, "turn/completed", backfillTurn),
    );
    await vi.advanceTimersByTimeAsync(Date.UTC(2026, 0, 1, 0, 3, 55) - Date.now());
    await vi.waitFor(async () => {
      const plan = await get(upcoming.id);
      expect(plan, JSON.stringify(plan)).toMatchObject({ state: "completed", successfulRuns: 1 });
    });
    const lastTurn = requireValue((await get(upcoming.id))?.lastRun?.turnId);
    await vi.advanceTimersByTimeAsync(600);
    await active.fixture.collector.waitFor((message) =>
      turnEvent(message, "turn/completed", lastTurn),
    );
    const recovered = await active.fixture.mappingStore.getThread(
      hostThreadIdSchema.parse(threadId),
    );
    expect(recovered?.nativeSessionRef).toEqual(savedThread.nativeSessionRef);
    const commands = await readFile(
      path.join(directory, "fixture-native", "commands.jsonl"),
      "utf8",
    );
    expect(commands.trim().split("\n")).toHaveLength(3);
  } finally {
    await active.stop();
    await rm(directory, { recursive: true, force: true });
    vi.useRealTimers();
  }
});

it.each(["busy", "approval", "question"])(
  "queues a schedule while Thread has %s work",
  async (kind) => {
    const directory = await mkdtemp(path.join(tmpdir(), "codexhost-schedule-busy-"));
    vi.useFakeTimers({
      toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"],
    });
    const registry = new DelegationControlRegistry();
    const fixture = createFixture({
      mappingStoreDirectory: directory,
      onDelegationApi: (api) => registry.register(api, { harnessCatalog: true }),
    });
    const scheduler = schedulerFor(directory, registry);
    try {
      await scheduler.start();
      const threadId = await startPiThread(fixture);
      const firstTurn = await startPiTurn(fixture, threadId, 2);
      const session = requireValue(fixture.adapter.sessions[0]);
      let approvalId: string | number | undefined;
      if (kind === "approval") {
        session.requestApproval("Approve fixture action");
        approvalId = requiredMessageId(
          await fixture.collector.waitFor((message) =>
            method(message, "mcpServer/elicitation/request"),
          ),
        );
      }
      if (kind === "question") {
        session.askQuestion({
          id: "value",
          type: "text",
          prompt: "Value?",
          multiline: false,
          optional: false,
          secret: false,
        });
        await fixture.collector.waitFor((message) => method(message, "item/tool/requestUserInput"));
      }
      const plan = await scheduler.add(
        { threadId, trigger: { kind: "delay", delayMs: 1000 }, message: "after foreground" },
        "local-cli",
      );
      await vi.advanceTimersByTimeAsync(1000);
      await vi.waitFor(async () => {
        expect(await scheduler.get({ id: plan.id, threadId })).toMatchObject({
          state: "active",
          pending: { phase: "queued" },
          lastError: { code: "THREAD_BUSY" },
        });
      });
      expect(
        fixture.collector.messages.filter((message) => method(message, "turn/started")),
      ).toHaveLength(1);
      if (approvalId !== undefined)
        writeRequest(fixture.desktopInput, {
          id: approvalId,
          result: { action: "accept", content: {} },
        });
      if (kind === "question") {
        const snapshot = await registry.read({ threadId, view: "result" });
        await registry.answer({
          threadId,
          interactionId: requireValue(snapshot.pendingQuestions?.[0]?.interactionId),
          result: { answers: { value: { answers: ["fixture answer"] } } },
        });
      }
      if (kind !== "busy")
        await vi.waitFor(() => expect(session.interactionResponses).toHaveLength(1));
      session.succeedTurn();
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", firstTurn));
      await vi.advanceTimersByTimeAsync(2500);
      await vi.waitFor(async () => {
        expect(await scheduler.get({ id: plan.id, threadId })).toMatchObject({
          state: "completed",
        });
      });
      expect(
        fixture.collector.messages.filter((message) => method(message, "turn/started")),
      ).toHaveLength(2);
      session.succeedTurn();
    } finally {
      await scheduler.stop();
      registry.close();
      await closeFixture(fixture);
      await rm(directory, { recursive: true, force: true });
      vi.useRealTimers();
    }
  },
);
