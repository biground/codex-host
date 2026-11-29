import type { Readable } from "node:stream";
import { MAX_SCHEDULE_MESSAGE_BYTES } from "@codexhost/shared-contracts";

import { resolveCliTextInput } from "./delegation-cli-text-input.js";
import { parseDelegationArguments, type DelegationCliArguments } from "./delegation-cli-options.js";
import {
  DELEGATION_RUNTIME_ENDPOINT_ENV,
  DELEGATION_RUNTIME_TOKEN_ENV,
  DELEGATION_THREAD_ID_ENV,
  NATIVE_CODEX_THREAD_ID_ENV,
  DelegationControlError,
} from "./delegation-types.js";

export type ThreadScheduleCommand = "add" | "list" | "get" | "cancel";

export interface ThreadScheduleRequest {
  command: ThreadScheduleCommand;
  path: `/v1/schedule/${ThreadScheduleCommand}`;
  body: Record<string, unknown>;
}

function option(parsed: DelegationCliArguments, name: string): string | undefined {
  return parsed.options.get(name);
}

function rejectUnknown(parsed: DelegationCliArguments, allowed: readonly string[]): void {
  const known = new Set([...allowed, "--format"]);
  for (const name of parsed.options.keys()) {
    if (!known.has(name))
      throw new DelegationControlError("INVALID_ARGUMENT", `Unknown option '${name}'`);
  }
}

function positiveInteger(value: string, name: string): number {
  if (!/^[0-9]+$/u.test(value))
    throw new DelegationControlError("INVALID_ARGUMENT", `${name} must be a positive integer`);
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0)
    throw new DelegationControlError("INVALID_ARGUMENT", `${name} must be a positive integer`);
  return number;
}

function normalizeThreadId(value: string): string {
  const prefix = "codex://threads/";
  const normalized = value.startsWith(prefix) ? value.slice(prefix.length) : value;
  if (
    !normalized ||
    normalized.includes("/") ||
    normalized.includes("?") ||
    normalized.includes("#")
  )
    throw new DelegationControlError("INVALID_ARGUMENT", "Thread identifier is invalid");
  return normalized;
}

function parseDelay(value: string): number {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)?$/u.exec(value);
  if (!match) throw new DelegationControlError("INVALID_ARGUMENT", "--delay must be a duration");
  const amount = Number(match[1]);
  const multiplier =
    match[2] === "d"
      ? 86_400_000
      : match[2] === "h"
        ? 3_600_000
        : match[2] === "m"
          ? 60_000
          : match[2] === "s"
            ? 1_000
            : 1;
  const delayMs = amount * multiplier;
  if (!Number.isSafeInteger(delayMs) || delayMs <= 0)
    throw new DelegationControlError("INVALID_ARGUMENT", "--delay must be a positive duration");
  return delayMs;
}

function scheduleTargetFromOptions(parsed: DelegationCliArguments, threadId: string | undefined) {
  const explicit = option(parsed, "--thread");
  if (explicit !== undefined) return normalizeThreadId(explicit);
  if (threadId !== undefined) return normalizeThreadId(threadId);
  throw new DelegationControlError(
    "INVALID_ARGUMENT",
    "--thread is required when the caller Thread is unknown or the CLI uses external credentials",
  );
}

/** Build one schedule request and enforce the Host-only caller Thread inference rule. */
export async function parseThreadScheduleRequest(input: {
  command: string | undefined;
  arguments: readonly string[];
  environment: NodeJS.ProcessEnv;
  stdin?: Readable & { isTTY?: boolean };
}): Promise<ThreadScheduleRequest> {
  const command = input.command;
  if (command !== "add" && command !== "list" && command !== "get" && command !== "cancel")
    throw new DelegationControlError(
      "INVALID_ARGUMENT",
      "Unknown thread schedule command. Run 'codexhost thread schedule --help'.",
    );
  const parsed = parseDelegationArguments(input.arguments);

  const target = (): string => {
    // External credentials authenticate as local-cli and have no verified Thread identity;
    // CODEXHOST_THREAD_ID/CODEX_THREAD_ID are only meaningful in Host-provided processes.
    const callerThreadId =
      input.environment[DELEGATION_RUNTIME_ENDPOINT_ENV] &&
      input.environment[DELEGATION_RUNTIME_TOKEN_ENV]
        ? input.environment[DELEGATION_THREAD_ID_ENV] ||
          input.environment[NATIVE_CODEX_THREAD_ID_ENV]
        : undefined;
    return scheduleTargetFromOptions(parsed, callerThreadId);
  };

  if (command === "add") {
    rejectUnknown(parsed, [
      "--thread",
      "--cron",
      "--at",
      "--delay",
      "--in",
      "--tz",
      "--message",
      "--message-file",
      "--label",
      "--max-runs",
      "--misfire",
      "--request-id",
    ]);
    if (parsed.positionals.length > 0)
      throw new DelegationControlError(
        "INVALID_ARGUMENT",
        "thread schedule add accepts no positional arguments",
      );
    const triggerOptions = ["--cron", "--at", "--delay", "--in"].filter((name) =>
      parsed.options.has(name),
    );
    if (triggerOptions.length !== 1)
      throw new DelegationControlError(
        "INVALID_ARGUMENT",
        "thread schedule add requires exactly one of --cron, --at, --delay or --in",
      );
    const triggerOption = triggerOptions[0];
    if (!triggerOption)
      throw new DelegationControlError("INVALID_ARGUMENT", "A schedule trigger is required");
    const triggerValue = option(parsed, triggerOption);
    if (!triggerValue)
      throw new DelegationControlError("INVALID_ARGUMENT", `${triggerOption} requires a value`);
    if (option(parsed, "--tz") !== undefined && triggerOption !== "--cron")
      throw new DelegationControlError("INVALID_ARGUMENT", "--tz requires --cron");
    const message = await resolveCliTextInput(parsed.options, "--message", input.stdin, {
      preserveTrailingNewline: true,
    });
    if (!message?.trim())
      throw new DelegationControlError(
        "INVALID_ARGUMENT",
        "thread schedule add requires --message or --message-file",
      );
    if (Buffer.byteLength(message, "utf8") > MAX_SCHEDULE_MESSAGE_BYTES)
      throw new DelegationControlError("INVALID_ARGUMENT", "Schedule message exceeds 256 KiB");
    const trigger =
      triggerOption === "--cron"
        ? {
            kind: "cron" as const,
            expression: triggerValue,
            ...(option(parsed, "--tz") ? { timeZone: option(parsed, "--tz") } : {}),
          }
        : triggerOption === "--at"
          ? { kind: "at" as const, at: triggerValue }
          : { kind: "delay" as const, delayMs: parseDelay(triggerValue) };
    const threadId = target();
    const maxRuns = option(parsed, "--max-runs");
    const misfire = option(parsed, "--misfire");
    if (misfire !== undefined && misfire !== "fire-once" && misfire !== "skip")
      throw new DelegationControlError("INVALID_ARGUMENT", "--misfire must be fire-once or skip");
    return {
      command,
      path: "/v1/schedule/add",
      body: {
        threadId,
        trigger,
        message,
        ...(option(parsed, "--label") !== undefined ? { label: option(parsed, "--label") } : {}),
        ...(maxRuns !== undefined ? { maxRuns: positiveInteger(maxRuns, "--max-runs") } : {}),
        ...(misfire !== undefined ? { misfire } : {}),
        ...(option(parsed, "--request-id") !== undefined
          ? { requestId: option(parsed, "--request-id") }
          : {}),
      },
    };
  }

  rejectUnknown(parsed, ["--thread"]);
  const threadId = target();
  if (command === "list") {
    if (parsed.positionals.length > 0)
      throw new DelegationControlError(
        "INVALID_ARGUMENT",
        "thread schedule list accepts no positional arguments",
      );
    return { command, path: "/v1/schedule/list", body: { threadId } };
  }
  if (parsed.positionals.length !== 1 || !parsed.positionals[0])
    throw new DelegationControlError(
      "INVALID_ARGUMENT",
      `thread schedule ${command} requires one schedule identifier`,
    );
  return {
    command,
    path: `/v1/schedule/${command}`,
    body: { threadId, id: parsed.positionals[0] },
  };
}
