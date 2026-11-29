import { randomBytes } from "node:crypto";
import { open, mkdir, readdir, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";

import type { ScheduleAddInput, ScheduleIdInput } from "@codexhost/shared-contracts";
import { parseScheduleCron } from "./thread-schedule-time.js";

export const THREAD_SCHEDULE_FORMAT_VERSION = 1;

export type ScheduleState = "active" | "completed" | "cancelled" | "failed";
export type SchedulePendingPhase = "queued" | "dispatching";
export type ScheduleRunOutcome = "accepted" | "skipped" | "unknown" | "expired" | "rejected";

export interface StoredScheduleTarget {
  kind: "external" | "native";
  harnessId?: string | undefined;
}

export interface SchedulePending {
  phase: SchedulePendingPhase;
  runId: string;
  scheduledAt: string;
  attempt: number;
  firstAttemptAt: string;
  nextAttemptAt: string;
  /** Set only after the durable dispatch marker was written. */
  markedAt?: string | undefined;
}

export interface ScheduleLastRun {
  runId: string;
  scheduledAt: string;
  outcome: ScheduleRunOutcome;
  startedAt?: string | undefined;
  completedAt?: string | undefined;
  turnId?: string | undefined;
  error?: ScheduleError | undefined;
}

export interface ScheduleError {
  code: string;
  message: string;
  at?: string | undefined;
  details?: Record<string, unknown> | undefined;
}

export interface StoredThreadSchedule {
  id: string;
  threadId: string;
  owner: string;
  /** First resolved target identity; prevents an external Thread from falling back to native. */
  target: StoredScheduleTarget;
  trigger: ScheduleAddInput["trigger"];
  message: string;
  label?: string | undefined;
  maxRuns?: number | undefined;
  misfire: "fire-once" | "skip";
  requestId?: string | undefined;
  /** Time-independent normalized request fingerprint for requestId replay. */
  requestFingerprint?: string | undefined;
  createdAt: string;
  updatedAt: string;
  state: ScheduleState;
  /** The next monotonic due cursor. Null means no future run remains. */
  nextAt: string | null;
  successfulRuns: number;
  consecutiveUnknown: number;
  pending?: SchedulePending | undefined;
  lastRun?: ScheduleLastRun | undefined;
  lastError?: ScheduleError | undefined;
}

export interface ThreadScheduleStoreOptions {
  diagnose?: (error: unknown) => void;
}

interface ScheduleFile {
  formatVersion: typeof THREAD_SCHEDULE_FORMAT_VERSION;
  plan: StoredThreadSchedule;
}

type ScheduleMutation<T> = (current: StoredThreadSchedule | undefined) => {
  value: T;
  plan?: StoredThreadSchedule;
};

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

function clone<T>(value: T): T {
  return structuredClone(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}

function optionalObject(value: unknown): value is Record<string, unknown> | undefined {
  return value === undefined || isRecord(value);
}

function validTimestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function validError(value: unknown): value is ScheduleError {
  if (!isRecord(value) || typeof value.code !== "string" || value.code.length === 0) return false;
  return (
    typeof value.message === "string" &&
    value.message.length > 0 &&
    (value.at === undefined || validTimestamp(value.at)) &&
    optionalObject(value.details)
  );
}

function validTrigger(value: unknown): value is ScheduleAddInput["trigger"] {
  if (!isRecord(value) || typeof value.kind !== "string") return false;
  if (value.kind === "cron") {
    return (
      typeof value.expression === "string" &&
      value.expression.trim().length > 0 &&
      (value.timeZone === undefined ||
        (typeof value.timeZone === "string" && value.timeZone.length > 0))
    );
  }
  if (value.kind === "at") return typeof value.at === "string" && value.at.length > 0;
  return (
    value.kind === "delay" && Number.isSafeInteger(value.delayMs) && (value.delayMs as number) > 0
  );
}

function validTarget(value: unknown): value is StoredScheduleTarget {
  return (
    isRecord(value) &&
    (value.kind === "external" || value.kind === "native") &&
    (value.harnessId === undefined ||
      (typeof value.harnessId === "string" && value.harnessId.length > 0))
  );
}

function validPending(value: unknown): value is SchedulePending {
  if (!isRecord(value)) return false;
  return (
    (value.phase === "queued" || value.phase === "dispatching") &&
    typeof value.runId === "string" &&
    value.runId.length > 0 &&
    validTimestamp(value.scheduledAt) &&
    Number.isSafeInteger(value.attempt) &&
    (value.attempt as number) >= 0 &&
    validTimestamp(value.firstAttemptAt) &&
    validTimestamp(value.nextAttemptAt) &&
    (value.markedAt === undefined || validTimestamp(value.markedAt))
  );
}

function validLastRun(value: unknown): value is ScheduleLastRun {
  if (!isRecord(value)) return false;
  return (
    typeof value.runId === "string" &&
    value.runId.length > 0 &&
    validTimestamp(value.scheduledAt) &&
    ["accepted", "skipped", "unknown", "expired", "rejected"].includes(value.outcome as string) &&
    (value.startedAt === undefined || validTimestamp(value.startedAt)) &&
    (value.completedAt === undefined || validTimestamp(value.completedAt)) &&
    (value.turnId === undefined || (typeof value.turnId === "string" && value.turnId.length > 0)) &&
    (value.error === undefined || validError(value.error))
  );
}

class UnsupportedScheduleFormatError extends Error {
  constructor(name: string, version: number) {
    super(`unsupported schedule format version ${version} in ${name}`);
    this.name = "UnsupportedScheduleFormatError";
  }
}

function parseScheduleFile(raw: string, name: string): StoredThreadSchedule {
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) throw new Error(`unrecognized schedule record ${name}`);
  if (
    Number.isInteger(parsed.formatVersion) &&
    parsed.formatVersion !== THREAD_SCHEDULE_FORMAT_VERSION
  ) {
    throw new UnsupportedScheduleFormatError(name, parsed.formatVersion as number);
  }
  if (parsed.formatVersion !== THREAD_SCHEDULE_FORMAT_VERSION) {
    throw new Error(`unrecognized schedule record ${name}`);
  }
  const plan = parsed.plan;
  if (!isRecord(plan)) throw new Error(`schedule record ${name} has no plan`);
  const successfulRuns = plan.successfulRuns;
  const consecutiveUnknown = plan.consecutiveUnknown;
  const target = plan.target;
  const pending = plan.pending;
  const lastRun = plan.lastRun;
  const lastError = plan.lastError;
  if (
    typeof plan.id !== "string" ||
    !ID_PATTERN.test(plan.id) ||
    typeof plan.threadId !== "string" ||
    plan.threadId.length === 0 ||
    typeof plan.owner !== "string" ||
    plan.owner.length === 0 ||
    !validTarget(target) ||
    !validTrigger(plan.trigger) ||
    typeof plan.message !== "string" ||
    typeof plan.createdAt !== "string" ||
    typeof plan.updatedAt !== "string" ||
    !validTimestamp(plan.createdAt) ||
    !validTimestamp(plan.updatedAt) ||
    !["active", "completed", "cancelled", "failed"].includes(plan.state as string) ||
    (plan.state === "active" ? !validTimestamp(plan.nextAt) : plan.nextAt !== null) ||
    !Number.isSafeInteger(successfulRuns) ||
    (successfulRuns as number) < 0 ||
    !Number.isSafeInteger(consecutiveUnknown) ||
    (consecutiveUnknown as number) < 0 ||
    !["fire-once", "skip"].includes(plan.misfire as string) ||
    !optionalString(plan.label) ||
    !optionalString(plan.requestId) ||
    !optionalString(plan.requestFingerprint) ||
    (plan.maxRuns !== undefined &&
      (!Number.isSafeInteger(plan.maxRuns) || (plan.maxRuns as number) < 1)) ||
    (pending !== undefined && !validPending(pending)) ||
    (lastRun !== undefined && !validLastRun(lastRun)) ||
    (lastError !== undefined && !validError(lastError))
  ) {
    throw new Error(`invalid schedule record ${name}`);
  }
  const stored = plan as unknown as StoredThreadSchedule;
  if (stored.trigger.kind === "cron")
    parseScheduleCron(stored.trigger.expression, stored.trigger.timeZone ?? "UTC");
  return stored;
}

function invalidName(name: string): boolean {
  return !name.endsWith(".json") || !ID_PATTERN.test(name.slice(0, -5));
}

/**
 * Durable one-file-per-plan storage. Every mutation is serialized in-process,
 * written to a synced private temporary file, and atomically renamed into place.
 */
export class ThreadScheduleStore {
  readonly #directory: string;
  readonly #diagnose: (error: unknown) => void;
  readonly #plans = new Map<string, StoredThreadSchedule>();
  readonly #reservedIds = new Set<string>();
  #loaded = false;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(directory: string, options: ThreadScheduleStoreOptions = {}) {
    this.#directory = path.resolve(directory);
    this.#diagnose = options.diagnose ?? (() => undefined);
  }

  async load(): Promise<StoredThreadSchedule[]> {
    return this.#serialize(() => this.#loadUnlocked());
  }

  list(): Promise<StoredThreadSchedule[]> {
    return this.load();
  }

  get(id: string): Promise<StoredThreadSchedule | undefined> {
    return this.#serialize(async () => {
      await this.#ensureLoaded();
      const plan = this.#plans.get(id);
      return plan ? clone(plan) : undefined;
    });
  }

  async getFor(input: ScheduleIdInput): Promise<StoredThreadSchedule | undefined> {
    const plan = await this.get(input.id);
    return plan?.threadId === input.threadId ? plan : undefined;
  }

  async save(plan: StoredThreadSchedule): Promise<void> {
    await this.#serialize(async () => {
      await this.#ensureLoaded();
      this.#validatePlan(plan);
      await this.#write(plan);
      this.#plans.set(plan.id, clone(plan));
    });
  }

  /** Apply a state transition and persist it before exposing the result. */
  async transaction<T>(id: string, mutate: ScheduleMutation<T>): Promise<T> {
    return this.#serialize(async () => {
      await this.#ensureLoaded();
      const current = this.#plans.get(id);
      const result = mutate(current ? clone(current) : undefined);
      if (result.plan) {
        this.#validatePlan(result.plan);
        await this.#write(result.plan);
        this.#plans.set(id, clone(result.plan));
      }
      return result.value;
    });
  }

  async flush(): Promise<void> {
    await this.#queue;
  }

  #file(id: string): string {
    if (!ID_PATTERN.test(id)) throw new Error("Invalid schedule id");
    return path.join(this.#directory, `${id}.json`);
  }

  async #ensureLoaded(): Promise<void> {
    if (!this.#loaded) await this.#loadUnlocked();
  }

  async #loadUnlocked(): Promise<StoredThreadSchedule[]> {
    if (this.#loaded) return [...this.#plans.values()].map(clone);
    let names: string[];
    try {
      names = await readdir(this.#directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.#loaded = true;
        return [];
      }
      throw error;
    }
    for (const name of names) {
      if (invalidName(name)) continue;
      const file = path.join(this.#directory, name);
      try {
        const plan = parseScheduleFile(await readFile(file, "utf8"), name);
        if (path.basename(file, ".json") !== plan.id) {
          throw new Error(`schedule file ${name} does not match plan id`);
        }
        this.#plans.set(plan.id, plan);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        this.#diagnose(error);
        if (error instanceof UnsupportedScheduleFormatError) {
          this.#reservedIds.add(name.slice(0, -5));
          continue;
        }
        await rename(file, `${file}.corrupt-${Date.now()}-${randomBytes(4).toString("hex")}`).catch(
          (renameError) => this.#diagnose(renameError),
        );
      }
    }
    this.#loaded = true;
    return [...this.#plans.values()].map(clone);
  }

  #validatePlan(plan: StoredThreadSchedule): void {
    if (!ID_PATTERN.test(plan.id)) throw new Error("Invalid schedule id");
    if (!plan.threadId || !plan.owner || !plan.message || !validTarget(plan.target))
      throw new Error("Invalid schedule plan");
    if (
      !validTrigger(plan.trigger) ||
      !validTimestamp(plan.createdAt) ||
      !validTimestamp(plan.updatedAt)
    )
      throw new Error("Invalid schedule plan timestamps or trigger");
    if (plan.nextAt !== null && !validTimestamp(plan.nextAt)) throw new Error("Invalid nextAt");
    if (plan.pending !== undefined && !validPending(plan.pending))
      throw new Error("Invalid pending run");
    if (plan.lastRun !== undefined && !validLastRun(plan.lastRun))
      throw new Error("Invalid last run");
    if (plan.lastError !== undefined && !validError(plan.lastError))
      throw new Error("Invalid last error");
    if (!Number.isSafeInteger(plan.successfulRuns) || plan.successfulRuns < 0)
      throw new Error("Invalid successful run count");
    if (!Number.isSafeInteger(plan.consecutiveUnknown) || plan.consecutiveUnknown < 0)
      throw new Error("Invalid unknown run count");
  }

  async #write(plan: StoredThreadSchedule): Promise<void> {
    if (this.#reservedIds.has(plan.id)) {
      throw new Error(`schedule id ${plan.id} is reserved by an unsupported format version`);
    }
    await mkdir(this.#directory, { recursive: true, mode: 0o700 });
    const target = this.#file(plan.id);
    const temporary = `${target}.${randomBytes(8).toString("hex")}.tmp`;
    const document: ScheduleFile = {
      formatVersion: THREAD_SCHEDULE_FORMAT_VERSION,
      plan: clone(plan),
    };
    try {
      const handle = await open(temporary, "wx", 0o600);
      try {
        await handle.writeFile(`${JSON.stringify(document)}\n`, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporary, target);
      // Directory fsync is not available on every supported platform. The file
      // itself is synced; a best-effort directory flush closes the rename window.
      try {
        const directory = await open(this.#directory, "r");
        try {
          await directory.sync();
        } finally {
          await directory.close();
        }
      } catch {
        // Windows rejects opening directories as file handles.
      }
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }

  #serialize<T>(operation: () => Promise<T>): Promise<T> {
    const task = this.#queue.then(operation, operation);
    this.#queue = task.catch(() => undefined);
    return task;
  }
}
