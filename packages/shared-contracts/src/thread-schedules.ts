import { z } from "zod";

/** The maximum UTF-8 message size accepted by schedule creation. */
export const MAX_SCHEDULE_MESSAGE_BYTES = 256 * 1024;

const nonEmptyString = z.string().min(1);
const scheduleThreadId = nonEmptyString;
const scheduleId = nonEmptyString;

export const scheduleTargetSchema = z.strictObject({
  threadId: scheduleThreadId,
});
export type ScheduleTargetInput = z.infer<typeof scheduleTargetSchema>;

export const scheduleIdSchema = z.strictObject({
  threadId: scheduleThreadId,
  id: scheduleId,
});
export type ScheduleIdInput = z.infer<typeof scheduleIdSchema>;

const scheduleTriggerSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("cron"),
    expression: nonEmptyString,
    timeZone: nonEmptyString.optional(),
  }),
  z.strictObject({
    kind: z.literal("at"),
    at: nonEmptyString,
  }),
  z.strictObject({
    kind: z.literal("delay"),
    delayMs: z.number().int().positive(),
  }),
]);

const scheduleMessage = nonEmptyString.refine(
  (value) => new TextEncoder().encode(value).byteLength <= MAX_SCHEDULE_MESSAGE_BYTES,
  `message must be no more than ${MAX_SCHEDULE_MESSAGE_BYTES} UTF-8 bytes`,
);

export const scheduleAddSchema = z.strictObject({
  threadId: scheduleThreadId,
  trigger: scheduleTriggerSchema,
  message: scheduleMessage,
  label: nonEmptyString.optional(),
  maxRuns: z.number().int().positive().optional(),
  misfire: z.enum(["fire-once", "skip"]).optional(),
  requestId: nonEmptyString.optional(),
});
export type ScheduleAddInput = z.infer<typeof scheduleAddSchema>;

const schedulePendingSchema = z.strictObject({
  phase: z.enum(["queued", "dispatching"]),
  runId: nonEmptyString,
  scheduledAt: nonEmptyString,
  attempt: z.number().int().nonnegative(),
  firstAttemptAt: nonEmptyString,
  nextAttemptAt: nonEmptyString,
  markedAt: nonEmptyString.optional(),
});

const scheduleErrorSchema = z.strictObject({
  code: nonEmptyString,
  message: nonEmptyString,
  at: nonEmptyString.optional(),
  details: z.record(z.string(), z.unknown()).optional(),
});

const scheduleLastRunSchema = z.strictObject({
  runId: nonEmptyString,
  scheduledAt: nonEmptyString,
  outcome: z.enum(["accepted", "skipped", "unknown", "expired", "rejected"]),
  startedAt: nonEmptyString.optional(),
  completedAt: nonEmptyString.optional(),
  turnId: nonEmptyString.optional(),
  error: scheduleErrorSchema.optional(),
});

/** Public, message-free projection returned by Thread schedule listing. */
export const scheduleSummarySchema = z.strictObject({
  id: scheduleId,
  threadId: scheduleThreadId,
  label: nonEmptyString.optional(),
  state: z.enum(["active", "completed", "cancelled", "failed"]),
  trigger: scheduleTriggerSchema,
  misfire: z.enum(["fire-once", "skip"]),
  nextAt: nonEmptyString.nullable(),
  maxRuns: z.number().int().positive().optional(),
  successfulRuns: z.number().int().nonnegative(),
  consecutiveUnknown: z.number().int().nonnegative(),
  pending: schedulePendingSchema.optional(),
  lastRun: scheduleLastRunSchema.optional(),
  lastError: scheduleErrorSchema.optional(),
});
export type ScheduleSummary = z.infer<typeof scheduleSummarySchema>;

export const scheduleListResultSchema = z.strictObject({
  schedules: z.array(scheduleSummarySchema),
});
export type ScheduleListResult = z.infer<typeof scheduleListResultSchema>;
