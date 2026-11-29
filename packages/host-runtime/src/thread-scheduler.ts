import { createHash, randomUUID } from "node:crypto";
import { setImmediate as nextEventLoopTurn } from "node:timers/promises";
import type {
  ScheduleAddInput,
  ScheduleIdInput,
  ScheduleListResult,
  ScheduleTargetInput,
} from "@codexhost/shared-contracts";
import { DelegationControlError } from "./delegation-types.js";
import { parseScheduleCron, scheduleTimerDelay } from "./thread-schedule-time.js";
import {
  ThreadScheduleStore,
  type ScheduleError,
  type ScheduleRunOutcome,
  type StoredThreadSchedule,
} from "./thread-schedule-store.js";

export interface ScheduleTarget {
  threadId: string;
  kind: "external" | "native";
  harnessId?: string;
}

export interface ScheduleSendInput {
  target: ScheduleTarget;
  message: string;
  beforeStart(): Promise<void>;
  signal: AbortSignal;
}

export interface ThreadSchedulerOptions {
  directory: string;
  target(threadId: string): Promise<ScheduleTarget>;
  send(input: ScheduleSendInput): Promise<{ turnId: string }>;
  diagnose?(error: unknown): void;
  now?(): number;
  setTimeout?(callback: () => void, delay: number): TimerHandle;
  clearTimeout?(timer: TimerHandle): void;
  concurrency?: number;
  attemptTimeoutMs?: number;
  retryWindowMs?: number;
  idFactory?(): string;
}

const MISFIRE_GRACE_MS = 30_000;
const RETRY_BASE_MS = 2000;
const RETRY_MAX_MS = 60_000;
const RETRY_WINDOW_MS = 6 * 60 * 60_000;
const ATTEMPT_TIMEOUT_MS = 120_000;
const OUTCOME_UNKNOWN = "OUTCOME_UNKNOWN";
const UNKNOWN_BREAKER = 3;
const MAX_DATE_MS = 8.64e15;
const ABSOLUTE_TIME =
  /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u;

type Lifecycle = "new" | "starting" | "running" | "stopped";
type TimerHandle = ReturnType<typeof setTimeout>;
type Outcome = { kind: "accepted"; turnId: string } | { kind: "error"; error: unknown };

const iso = (ms: number) => new Date(ms).toISOString();
const invalid = (message: string) => new DelegationControlError("INVALID_ARGUMENT", message);
const abort = (message = "Schedule delivery aborted") => new DOMException(message, "AbortError");
const STOPPED = abort("Thread scheduler stopped");

function absoluteTime(value: string): number {
  const parsed = Date.parse(value);
  const day = Date.parse(`${value.slice(0, 10)}T00:00:00Z`);
  if (
    !ABSOLUTE_TIME.test(value) ||
    !Number.isFinite(parsed) ||
    !Number.isFinite(day) ||
    iso(day).slice(0, 10) !== value.slice(0, 10)
  )
    throw invalid("--at must be a valid RFC3339 time with an explicit offset");
  return parsed;
}

function nextCron(trigger: Extract<ScheduleAddInput["trigger"], { kind: "cron" }>, after: number) {
  return parseScheduleCron(trigger.expression, trigger.timeZone ?? "UTC").next(after);
}

function advance(plan: StoredThreadSchedule, after: number): StoredThreadSchedule {
  const next = plan.trigger.kind === "cron" ? nextCron(plan.trigger, after) : null;
  return {
    ...plan,
    pending: undefined,
    nextAt: next === null ? null : iso(next),
    state: next === null ? "completed" : "active",
  };
}

function finalized(
  plan: StoredThreadSchedule,
  now: number,
  outcome: ScheduleRunOutcome,
  state: StoredThreadSchedule["state"],
  error?: ScheduleError,
  turnId?: string,
): StoredThreadSchedule {
  const pending = plan.pending;
  if (!pending) throw new Error("Cannot record the outcome of a schedule without a pending run");
  const recordedError = error ? { ...error, at: iso(now) } : undefined;
  return {
    ...plan,
    state,
    pending: undefined,
    updatedAt: iso(now),
    nextAt: state === "active" ? plan.nextAt : null,
    lastRun: {
      runId: pending.runId,
      scheduledAt: pending.scheduledAt,
      outcome,
      ...(pending.markedAt ? { startedAt: pending.markedAt } : {}),
      completedAt: iso(now),
      ...(turnId ? { turnId } : {}),
      ...(recordedError ? { error: recordedError } : {}),
    },
    lastError: recordedError,
  };
}

function unknown(plan: StoredThreadSchedule, now: number, reason: string) {
  if (!plan.pending) return plan;
  const consecutiveUnknown = plan.consecutiveUnknown + 1;
  const limitReached = consecutiveUnknown >= UNKNOWN_BREAKER;
  const cancelled = plan.state === "cancelled";
  const canContinue =
    !cancelled &&
    plan.trigger.kind === "cron" &&
    !limitReached &&
    (plan.maxRuns === undefined || plan.successfulRuns + 1 < plan.maxRuns);
  const advanced = canContinue
    ? advance(plan, Math.max(now, Date.parse(plan.pending.scheduledAt)))
    : plan;
  return {
    ...finalized(
      { ...advanced, pending: plan.pending },
      now,
      "unknown",
      cancelled ? "cancelled" : canContinue ? advanced.state : "failed",
      {
        code: OUTCOME_UNKNOWN,
        message: limitReached
          ? `Three consecutive dispatch outcomes are unknown. ${reason}`
          : reason,
      },
    ),
    consecutiveUnknown,
  };
}

function deliveryError(error: unknown): ScheduleError {
  return error instanceof DelegationControlError
    ? {
        code: error.code,
        message: error.message.slice(0, 1000),
        ...(error.details ? { details: error.details } : {}),
      }
    : { code: "SCHEDULE_FAILED", message: String(error).slice(0, 1000) };
}

function fingerprint(input: ScheduleAddInput): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        input.threadId,
        input.trigger.kind,
        input.trigger.kind === "cron"
          ? [input.trigger.expression.trim().replace(/\s+/gu, " "), input.trigger.timeZone]
          : input.trigger.kind === "at"
            ? input.trigger.at
            : input.trigger.delayMs,
        input.message,
        input.label,
        input.maxRuns,
        input.misfire ?? "fire-once",
      ]),
    )
    .digest("hex");
}

function sendUntilAborted(
  send: ThreadSchedulerOptions["send"],
  input: ScheduleSendInput,
): Promise<{ turnId: string }> {
  const signal = input.signal;
  let admission: Promise<void> | undefined;
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      // A marker write can be in progress at the timeout boundary. Let it finish
      // and give an already settled reply or a pre-call rejection time to propagate.
      void (async () => {
        await admission?.catch(() => undefined);
        await nextEventLoopTurn();
        reject(signal.reason);
      })();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void Promise.resolve()
      .then(() => {
        signal.throwIfAborted();
        return send({
          ...input,
          beforeStart: () => (admission = input.beforeStart()),
        });
      })
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", onAbort));
  });
}

export class ThreadScheduler {
  readonly #store: ThreadScheduleStore;
  readonly #options: ThreadSchedulerOptions;
  readonly #active = new Map<string, { id: string; controller: AbortController }>();
  readonly #deliveries = new Set<Promise<void>>();
  #lifecycle: Lifecycle = "new";
  #starting?: Promise<void>;
  #timer: TimerHandle | undefined;
  #pumping = false;
  #rescan = false;
  #storageRetryAt = 0;

  constructor(options: ThreadSchedulerOptions) {
    this.#options = options;
    this.#store = new ThreadScheduleStore(options.directory, {
      ...(options.diagnose ? { diagnose: options.diagnose } : {}),
    });
  }

  #now(): number {
    return this.#options.now?.() ?? Date.now();
  }

  async start(): Promise<void> {
    if (this.#lifecycle === "stopped") return;
    this.#starting ??= this.#initialize();
    await this.#starting;
  }

  async #initialize() {
    this.#lifecycle = "starting";
    for (const plan of await this.#store.load()) {
      if (this.#lifecycle !== "starting") return;
      if (plan.pending?.phase === "dispatching")
        await this.#store.save(
          unknown(plan, this.#now(), "The Host stopped before a Turn receipt was recorded."),
        );
    }
    if (this.#lifecycle === "starting") {
      this.#lifecycle = "running";
      this.#wake();
    }
  }

  async stop(): Promise<void> {
    this.#lifecycle = "stopped";
    this.#clearTimer();
    for (const { controller } of this.#active.values()) controller.abort(STOPPED);
    await this.#starting?.catch(() => undefined);
    await Promise.allSettled(this.#deliveries);
    await this.#store.flush();
  }

  #assertRunning() {
    if (this.#lifecycle !== "running")
      throw new DelegationControlError("RUNTIME_UNREACHABLE", "Thread scheduler is not running");
  }

  async add(input: ScheduleAddInput, owner: string): Promise<StoredThreadSchedule> {
    this.#assertRunning();
    const id = input.requestId
      ? createHash("sha256")
          .update(JSON.stringify([owner, input.requestId]))
          .digest("hex")
      : (this.#options.idFactory ?? randomUUID)();
    const digest = input.requestId ? fingerprint(input) : undefined;
    const replay = (existing: StoredThreadSchedule) => {
      if (!digest || existing.requestFingerprint !== digest)
        throw new DelegationControlError(
          "INVALID_ARGUMENT",
          "requestId was already used with other parameters",
          { scheduleCode: "SCHEDULE_CONFLICT" },
        );
      return existing;
    };
    if (input.requestId) {
      const existing = await this.#store.get(id);
      if (existing) return replay(existing);
    }
    if (!input.threadId.trim() || !input.message.trim())
      throw invalid("Thread and message are required");
    if (
      input.label !== undefined &&
      (!input.label.trim() || input.label.length > 128 || /[\r\n]/u.test(input.label))
    )
      throw invalid("label must be one nonempty line of at most 128 characters");
    if (
      input.maxRuns !== undefined &&
      (!Number.isSafeInteger(input.maxRuns) ||
        input.maxRuns < 1 ||
        (input.trigger.kind !== "cron" && input.maxRuns !== 1))
    )
      throw invalid("maxRuns must be a positive integer and a one-time plan can run once");
    const trigger =
      input.trigger.kind === "cron"
        ? {
            ...input.trigger,
            expression: input.trigger.expression.trim().replace(/\s+/gu, " "),
            timeZone: input.trigger.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
          }
        : input.trigger;
    const now = this.#now();
    let next: number | null;
    try {
      next =
        trigger.kind === "cron"
          ? nextCron(trigger, now)
          : trigger.kind === "at"
            ? absoluteTime(trigger.at)
            : now + trigger.delayMs;
    } catch (error) {
      if (error instanceof DelegationControlError) throw error;
      throw invalid(error instanceof Error ? error.message : String(error));
    }
    if (next === null) throw invalid("Cron has no future occurrence");
    if (
      (trigger.kind === "delay" &&
        (!Number.isSafeInteger(trigger.delayMs) || trigger.delayMs <= 0)) ||
      !Number.isSafeInteger(next) ||
      next > MAX_DATE_MS ||
      next < now
    )
      throw invalid(
        "The first trigger must be within the supported date range and must not be in the past",
      );
    const target = await this.#options.target(input.threadId);
    const plan: StoredThreadSchedule = {
      id,
      owner,
      threadId: target.threadId,
      target: { kind: target.kind, ...(target.harnessId ? { harnessId: target.harnessId } : {}) },
      trigger,
      message: input.message,
      ...(input.label !== undefined ? { label: input.label } : {}),
      ...(input.maxRuns !== undefined ? { maxRuns: input.maxRuns } : {}),
      ...(input.requestId && digest
        ? { requestId: input.requestId, requestFingerprint: digest }
        : {}),
      misfire: input.misfire ?? "fire-once",
      state: "active",
      createdAt: iso(now),
      updatedAt: iso(now),
      nextAt: iso(next),
      successfulRuns: 0,
      consecutiveUnknown: 0,
    };
    const result = await this.#store.transaction(id, (existing) => {
      this.#assertRunning();
      return existing ? { value: replay(existing) } : { value: plan, plan };
    });
    this.#wake();
    return result;
  }

  async list(input: ScheduleTargetInput): Promise<ScheduleListResult> {
    const schedules = (await this.#store.list())
      .filter((plan) => plan.threadId === input.threadId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      .map((plan) => ({
        id: plan.id,
        threadId: plan.threadId,
        label: plan.label,
        state: plan.state,
        trigger: plan.trigger,
        misfire: plan.misfire,
        nextAt: plan.nextAt,
        maxRuns: plan.maxRuns,
        successfulRuns: plan.successfulRuns,
        consecutiveUnknown: plan.consecutiveUnknown,
        pending: plan.pending,
        lastRun: plan.lastRun,
        lastError: plan.lastError,
      }));
    return { schedules };
  }

  get(input: ScheduleIdInput): Promise<StoredThreadSchedule | undefined> {
    return this.#store.getFor(input);
  }

  async cancel(input: ScheduleIdInput): Promise<StoredThreadSchedule | undefined> {
    const result = await this.#store.transaction(input.id, (existing) => {
      this.#assertRunning();
      if (existing?.threadId !== input.threadId) return { value: undefined };
      if (existing.state !== "active") return { value: existing };
      const plan: StoredThreadSchedule = {
        ...existing,
        state: "cancelled",
        nextAt: null,
        updatedAt: iso(this.#now()),
        pending: existing.pending?.phase === "dispatching" ? existing.pending : undefined,
      };
      return { value: plan, plan };
    });
    const active = this.#active.get(input.threadId);
    if (result?.state === "cancelled" && !result.pending && active?.id === input.id)
      active.controller.abort(abort());
    this.#wake();
    return result;
  }

  #clearTimer() {
    if (this.#timer !== undefined) (this.#options.clearTimeout ?? clearTimeout)(this.#timer);
    this.#timer = undefined;
  }

  #arm(delay: number) {
    this.#clearTimer();
    this.#timer = (this.#options.setTimeout ?? setTimeout)(() => {
      this.#timer = undefined;
      void this.#pump();
    }, delay);
    this.#timer.unref?.();
  }

  #wake() {
    if (this.#lifecycle !== "running") return;
    if (this.#pumping) this.#rescan = true;
    else this.#arm(0);
  }

  async #pump() {
    if (this.#pumping || this.#lifecycle !== "running") return;
    this.#pumping = true;
    let next = Infinity;
    try {
      const plans = await this.#store.list();
      if (this.#lifecycle !== "running") return;
      const now = this.#now();
      const dueAt = (plan: StoredThreadSchedule) =>
        Math.max(
          this.#storageRetryAt,
          Date.parse(plan.pending?.nextAttemptAt ?? plan.nextAt ?? ""),
        );
      for (const plan of plans
        .filter(
          (entry) =>
            entry.state === "active" ||
            (entry.state === "cancelled" && entry.pending?.phase === "dispatching"),
        )
        .sort((a, b) => dueAt(a) - dueAt(b) || a.id.localeCompare(b.id))) {
        if (this.#active.size >= (this.#options.concurrency ?? 4)) break;
        if (this.#active.has(plan.threadId)) continue;
        const due = dueAt(plan);
        if (!Number.isFinite(due)) continue;
        if (due > now) {
          next = due;
          break;
        }
        const controller = new AbortController();
        this.#active.set(plan.threadId, { id: plan.id, controller });
        const delivery = this.#deliver(plan.id, controller)
          .catch((error: unknown) => {
            this.#storageRetryAt = this.#now() + RETRY_BASE_MS;
            this.#options.diagnose?.(error);
          })
          .finally(() => {
            this.#deliveries.delete(delivery);
            this.#active.delete(plan.threadId);
            this.#wake();
          });
        this.#deliveries.add(delivery);
      }
    } catch (error) {
      this.#options.diagnose?.(error);
      next = this.#now() + RETRY_BASE_MS;
    } finally {
      this.#pumping = false;
      if (this.#lifecycle === "running") {
        if (this.#rescan) {
          this.#rescan = false;
          this.#wake();
        } else if (Number.isFinite(next)) this.#arm(scheduleTimerDelay(next, this.#now()));
      }
    }
  }

  async #deliver(id: string, controller: AbortController) {
    const queued = await this.#store.transaction(id, (current) => {
      if (!current || this.#lifecycle !== "running") return { value: undefined };
      const now = this.#now();
      if (current.pending?.phase === "dispatching")
        return {
          value: undefined,
          plan: unknown(current, now, "The previous receipt could not be saved."),
        };
      if (current.state !== "active" || !current.nextAt) return { value: undefined };
      if (current.pending) return { value: current };
      if (Date.parse(current.nextAt) > now) return { value: undefined };
      const plan: StoredThreadSchedule = {
        ...current,
        updatedAt: iso(now),
        pending: {
          phase: "queued",
          runId: `${id}@${current.nextAt}`,
          scheduledAt: current.nextAt,
          attempt: 0,
          firstAttemptAt: iso(now),
          nextAttemptAt: iso(now),
        },
      };
      if (plan.misfire === "skip" && now - Date.parse(current.nextAt) > MISFIRE_GRACE_MS) {
        const advanced = advance(plan, now);
        return {
          value: undefined,
          plan: finalized({ ...advanced, pending: plan.pending }, now, "skipped", advanced.state),
        };
      }
      return { value: plan, plan };
    });
    if (!queued?.pending || controller.signal.aborted || this.#lifecycle !== "running") return;
    const pending = queued.pending;
    const retryWindow = this.#options.retryWindowMs ?? RETRY_WINDOW_MS;
    if (this.#now() - Date.parse(pending.firstAttemptAt) >= retryWindow) {
      await this.#finish(id, pending.runId, {
        kind: "error",
        error: new DelegationControlError("DELEGATION_FAILED", "Schedule retry window expired", {
          notStarted: true,
        }),
      });
      return;
    }
    const timeout = (this.#options.setTimeout ?? setTimeout)(
      () => controller.abort(abort("Schedule delivery attempt timed out")),
      this.#options.attemptTimeoutMs ?? ATTEMPT_TIMEOUT_MS,
    );
    timeout.unref?.();
    const signal = controller.signal;
    let outcome: Outcome;
    try {
      const result = await sendUntilAborted(this.#options.send, {
        target: {
          threadId: queued.threadId,
          kind: queued.target.kind,
          ...(queued.target.harnessId ? { harnessId: queued.target.harnessId } : {}),
        },
        message: `[codexhost schedule]\nid=${id}\nrunId=${pending.runId}\nscheduledAt=${pending.scheduledAt}${queued.label ? `\nlabel=${queued.label}` : ""}\n\n${queued.message}`,
        signal,
        beforeStart: () =>
          this.#store.transaction(id, (current) => {
            signal.throwIfAborted();
            if (
              this.#lifecycle !== "running" ||
              current?.state !== "active" ||
              current.pending?.phase !== "queued" ||
              current.pending.runId !== pending.runId
            )
              throw abort();
            const now = iso(this.#now());
            return {
              value: undefined,
              plan: {
                ...current,
                updatedAt: now,
                pending: { ...current.pending, phase: "dispatching", markedAt: now },
              },
            };
          }),
      });
      if (!result.turnId) throw new Error("The Host returned no Turn ID");
      outcome = { kind: "accepted", turnId: result.turnId };
    } catch (error) {
      outcome = { kind: "error", error };
    } finally {
      (this.#options.clearTimeout ?? clearTimeout)(timeout);
    }
    await this.#finish(id, pending.runId, outcome);
  }

  async #finish(id: string, runId: string, outcome: Outcome) {
    await this.#store.transaction(id, (current) => {
      if (!current?.pending || current.pending.runId !== runId) return { value: undefined };
      const now = this.#now();
      const pending = current.pending;
      const after = Math.max(now, Date.parse(pending.scheduledAt));
      const cancelled = current.state === "cancelled";
      const settle = (plan: StoredThreadSchedule) => ({ value: undefined, plan });
      if (outcome.kind === "accepted" && pending.phase === "dispatching") {
        const next = advance(current, after);
        const successfulRuns = current.successfulRuns + 1;
        const state = cancelled
          ? "cancelled"
          : current.maxRuns !== undefined && successfulRuns >= current.maxRuns
            ? "completed"
            : next.state;
        return settle({
          ...finalized({ ...next, pending }, now, "accepted", state, undefined, outcome.turnId),
          successfulRuns,
          consecutiveUnknown: 0,
        });
      }
      const error = deliveryError(
        outcome.kind === "error" ? outcome.error : new Error("Missing dispatch marker"),
      );
      const definitiveRejection =
        error.code === "THREAD_BUSY" || error.details?.notStarted === true;
      if (
        this.#lifecycle !== "running" &&
        (outcome.kind !== "error" ||
          outcome.error === STOPPED ||
          (outcome.error instanceof Error && outcome.error.cause === STOPPED) ||
          !definitiveRejection)
      )
        return { value: undefined };
      const permanent =
        error.code === "THREAD_NOT_FOUND" ||
        error.code === "FORBIDDEN" ||
        error.code === "UNSUPPORTED" ||
        error.details?.archived === true ||
        error.details?.readOnly === true;
      if (permanent)
        return settle(
          finalized(current, now, "rejected", cancelled ? "cancelled" : "failed", error),
        );
      const knownNotStarted = definitiveRejection || pending.phase === "queued";
      if (!knownNotStarted) return settle(unknown(current, now, error.message));
      if (cancelled) return settle(finalized(current, now, "rejected", "cancelled", error));
      if (
        now - Date.parse(pending.firstAttemptAt) >=
        (this.#options.retryWindowMs ?? RETRY_WINDOW_MS)
      ) {
        const next = advance(current, after);
        return settle({
          ...finalized(
            { ...next, pending },
            now,
            "expired",
            current.trigger.kind === "cron" ? next.state : "failed",
            { code: "RETRY_WINDOW_EXPIRED", message: error.message },
          ),
          consecutiveUnknown: 0,
        });
      }
      const attempt = pending.attempt + 1;
      return settle({
        ...current,
        updatedAt: iso(now),
        lastError: { ...error, at: iso(now) },
        pending: {
          ...pending,
          phase: "queued",
          markedAt: undefined,
          attempt,
          nextAttemptAt: iso(
            now + Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(attempt - 1, 8)),
          ),
        },
      });
    });
  }
}
