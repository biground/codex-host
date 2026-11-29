import { realpath } from "node:fs/promises";
import path from "node:path";
import type { JsonObject } from "@codexhost/protocol-core";
import type { StoredThreadRecordV1 } from "@codexhost/mapping-store";
import { DelegationControlError } from "./delegation-types.js";
import type { ScheduleSendInput, ScheduleTarget } from "./thread-scheduler.js";
import { officialThreadListPageFromResponse } from "./thread-list-aggregator.js";

export interface ScheduledDelivery {
  target(threadId: string): Promise<ScheduleTarget>;
  send(input: ScheduleSendInput): Promise<{ turnId: string }>;
}

export type ScheduleAdmission = Pick<ScheduleSendInput, "beforeStart" | "signal">;

export function throwIfScheduledAborted(signal: AbortSignal): void {
  if (!signal.aborted) return;
  const error = new DelegationControlError(
    "DELEGATION_FAILED",
    "Scheduled delivery was aborted before the Turn started",
    { notStarted: true },
  );
  Object.assign(error, { cause: signal.reason });
  throw error;
}

export function assertScheduledExternal(
  record: StoredThreadRecordV1 | null,
): asserts record is StoredThreadRecordV1 {
  if (!record)
    throw new DelegationControlError("THREAD_NOT_FOUND", "External Thread was not found");
  if (record.archived) throw archived();
  if (record.subagent)
    throw new DelegationControlError("FORBIDDEN", "Thread is read-only", { readOnly: true });
  if (record.state !== "ready" || !record.nativeSessionRef)
    throw new DelegationControlError("UNSUPPORTED", "Thread has no recoverable Session", {
      notStarted: true,
    });
}

function archived(): DelegationControlError {
  return new DelegationControlError("FORBIDDEN", "Thread is archived", { archived: true });
}

async function rolloutScope(codexHome: string, rollout: string) {
  if (!path.isAbsolute(rollout)) return undefined;
  const file = await realpath(rollout).catch(() => null);
  if (!file) return undefined;
  for (const scope of ["sessions", "archived_sessions"] as const) {
    const root = await realpath(path.join(codexHome, scope)).catch(() => null);
    if (!root) continue;
    const relative = path.relative(root, file);
    if (
      relative &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    )
      return scope;
  }
  return undefined;
}

export async function assertScheduledNative(
  thread: JsonObject,
  codexHome: string,
  list: (params: JsonObject) => Promise<JsonObject>,
  signal?: AbortSignal,
): Promise<void> {
  if (thread.readOnly === true)
    throw new DelegationControlError("FORBIDDEN", "Thread is read-only", { readOnly: true });
  if (thread.archived === true) throw archived();
  if (thread.archived === false) return;
  if (typeof thread.path === "string") {
    const scope = await rolloutScope(codexHome, thread.path);
    if (scope === "archived_sessions") throw archived();
    if (scope === "sessions") return;
  }
  for (const isArchived of [true, false]) {
    const seen = new Set<string>();
    let cursor: string | null = null;
    for (let page = 0; page < 10; page++) {
      signal?.throwIfAborted();
      const result = officialThreadListPageFromResponse(
        await list({ archived: isArchived, limit: 100, cursor }),
      );
      if (result.data.some(({ id }) => id === thread.id)) {
        if (isArchived) throw archived();
        return;
      }
      cursor = result.nextCursor;
      if (!cursor || seen.has(cursor)) break;
      seen.add(cursor);
    }
  }
  throw new DelegationControlError(
    "RUNTIME_UNREACHABLE",
    "Could not verify Thread archive status",
    {
      notStarted: true,
    },
  );
}
