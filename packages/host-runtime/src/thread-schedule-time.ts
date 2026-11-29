const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const SEARCH_YEARS = 400;

type LocalDateTime = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
};

type ParsedField = {
  values: number[];
  wildcard: boolean;
};

type ParsedSchedule = {
  minute: ParsedField;
  hour: ParsedField;
  dayOfMonth: ParsedField;
  month: ParsedField;
  dayOfWeek: ParsedField;
};

type Schedule = {
  next(after: number): number | null;
};

const INTEGER_PATTERN = /^\d+$/;
const MONTH_NAMES = "JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC".split(" ");
const WEEKDAY_NAMES = "SUN MON TUE WED THU FRI SAT".split(" ");

function invalid(message: string): never {
  throw new Error(`Invalid schedule: ${message}`);
}

function parseInteger(value: string, fieldName: string): number {
  if (!INTEGER_PATTERN.test(value)) {
    invalid(`${fieldName} contains a non-integer value`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    invalid(`${fieldName} contains an integer outside the supported range`);
  }
  return parsed;
}

function parseField(
  expression: string,
  fieldName: string,
  minimum: number,
  maximum: number,
  normalize: (value: number) => number = (value) => value,
  names: readonly string[] = [],
): ParsedField {
  if (expression.length === 0) {
    invalid(`${fieldName} is empty`);
  }

  const values = new Set<number>();
  const parseValue = (value: string) => {
    const index = names.indexOf(value.toUpperCase());
    return index < 0 ? parseInteger(value, fieldName) : minimum + index;
  };
  for (const item of expression.split(",")) {
    if (item.length === 0) {
      invalid(`${fieldName} contains an empty list item`);
    }

    const slashIndex = item.indexOf("/");
    if (slashIndex !== -1 && item.indexOf("/", slashIndex + 1) !== -1) {
      invalid(`${fieldName} contains more than one step separator`);
    }

    const rangeExpression = slashIndex === -1 ? item : item.slice(0, slashIndex);
    const step = slashIndex === -1 ? 1 : parseInteger(item.slice(slashIndex + 1), fieldName);
    if (step < 1) {
      invalid(`${fieldName} has a step smaller than one`);
    }

    let rangeStart: number;
    let rangeEnd: number;
    if (rangeExpression === "*") {
      rangeStart = minimum;
      rangeEnd = maximum;
    } else {
      const rangeParts = rangeExpression.split("-");
      if (rangeParts.length > 2 || rangeParts.some((part) => part.length === 0)) {
        invalid(`${fieldName} contains a malformed range`);
      }
      const startText = rangeParts[0];
      if (startText === undefined) {
        invalid(`${fieldName} contains a malformed range`);
      }
      rangeStart = parseValue(startText);
      rangeEnd =
        rangeParts.length === 1
          ? slashIndex === -1
            ? rangeStart
            : maximum
          : parseValue(rangeParts[1] ?? "");
    }

    if (rangeStart < minimum || rangeStart > maximum || rangeEnd < minimum || rangeEnd > maximum) {
      invalid(`${fieldName} is outside ${minimum}-${maximum}`);
    }
    if (rangeStart > rangeEnd) {
      invalid(`${fieldName} has a descending range`);
    }

    for (let value = rangeStart; value <= rangeEnd; value += step) {
      values.add(normalize(value));
      if (value > rangeEnd - step) {
        break;
      }
    }
  }

  if (values.size === 0) {
    invalid(`${fieldName} has no values`);
  }

  return {
    values: [...values].sort((left, right) => left - right),
    wildcard: expression === "*",
  };
}

function parseExpression(expression: string): ParsedSchedule {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    invalid("expected five fields: minute hour day-of-month month day-of-week");
  }
  const [minute, hour, dayOfMonth, month, dayOfWeek] = fields;
  if (
    minute === undefined ||
    hour === undefined ||
    dayOfMonth === undefined ||
    month === undefined ||
    dayOfWeek === undefined
  ) {
    invalid("expected five fields: minute hour day-of-month month day-of-week");
  }

  return {
    minute: parseField(minute, "minute", 0, 59),
    hour: parseField(hour, "hour", 0, 23),
    dayOfMonth: parseField(dayOfMonth, "day-of-month", 1, 31),
    month: parseField(month, "month", 1, 12, undefined, MONTH_NAMES),
    dayOfWeek: parseField(
      dayOfWeek,
      "day-of-week",
      0,
      7,
      (value) => (value === 7 ? 0 : value),
      WEEKDAY_NAMES,
    ),
  };
}

function createUtcDate(
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
): Date {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, 0);
  return date;
}

function wallTimeKey(value: LocalDateTime): number {
  return createUtcDate(
    value.year,
    value.month,
    value.day,
    value.hour,
    value.minute,
    value.second,
  ).getTime();
}

function addCalendarDays(value: Pick<LocalDateTime, "year" | "month" | "day">, amount: number) {
  const date = createUtcDate(value.year, value.month, value.day);
  date.setUTCDate(date.getUTCDate() + amount);
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
  };
}

function dayOfWeek(year: number, month: number, day: number): number {
  return createUtcDate(year, month, day).getUTCDay();
}

function sameWallTime(left: LocalDateTime, right: LocalDateTime): boolean {
  return (
    left.year === right.year &&
    left.month === right.month &&
    left.day === right.day &&
    left.hour === right.hour &&
    left.minute === right.minute &&
    left.second === right.second
  );
}

function floorToMinute(value: number): number {
  return Math.floor(value / MINUTE_MS) * MINUTE_MS;
}

function createFormatter(timeZone: string): Intl.DateTimeFormat {
  if (/^[+-]\d{2}:?\d{2}$/.test(timeZone)) {
    throw new Error(`Invalid IANA time zone: ${timeZone}`);
  }
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
  } catch (error) {
    throw new Error(`Invalid IANA time zone: ${timeZone}`, { cause: error });
  }
}

function formatLocal(formatter: Intl.DateTimeFormat, timestamp: number): LocalDateTime {
  const parts = new Map(
    formatter
      .formatToParts(new Date(timestamp))
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, Number(part.value)]),
  );
  const fields = ["year", "month", "day", "hour", "minute", "second"] as const;
  for (const field of fields) {
    if (!Number.isFinite(parts.get(field))) {
      throw new Error(`Unable to read ${field} from the selected time zone`);
    }
  }
  const value = (field: (typeof fields)[number]) => {
    const result = parts.get(field);
    if (result === undefined) {
      throw new Error(`Unable to read ${field} from the selected time zone`);
    }
    return result;
  };
  return {
    year: value("year"),
    month: value("month"),
    day: value("day"),
    hour: value("hour"),
    minute: value("minute"),
    second: value("second"),
  };
}

function collectOffsets(formatter: Intl.DateTimeFormat, nominal: number): Set<number> {
  const offsets = new Set<number>();
  for (let delta = -3 * DAY_MS; delta <= 3 * DAY_MS; delta += 6 * 60 * MINUTE_MS) {
    const sample = nominal + delta;
    const local = formatLocal(formatter, sample);
    offsets.add(wallTimeKey(local) - sample);
  }
  return offsets;
}

function firstLegalInstantAfterWallTime(
  formatter: Intl.DateTimeFormat,
  target: LocalDateTime,
  nominal: number,
): number | null {
  const targetKey = wallTimeKey(target);
  let low = floorToMinute(nominal - 3 * DAY_MS);
  let high = floorToMinute(nominal + 3 * DAY_MS);

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const lowKey = wallTimeKey(formatLocal(formatter, low));
    const highKey = wallTimeKey(formatLocal(formatter, high));
    if (lowKey < targetKey && highKey >= targetKey) {
      break;
    }
    low -= 3 * DAY_MS;
    high += 3 * DAY_MS;
    if (attempt === 3) {
      return null;
    }
  }

  while (high - low > MINUTE_MS) {
    const midpoint = low + Math.floor((high - low) / MINUTE_MS / 2) * MINUTE_MS;
    const midpointKey = wallTimeKey(formatLocal(formatter, midpoint));
    if (midpointKey >= targetKey) {
      high = midpoint;
    } else {
      low = midpoint;
    }
  }
  return high;
}

function resolveWallTime(
  formatter: Intl.DateTimeFormat,
  target: LocalDateTime,
  offsets: Set<number>,
): number | null {
  const nominal = wallTimeKey(target);
  if (!Number.isFinite(nominal)) {
    return null;
  }

  const exactCandidates: number[] = [];
  for (const offset of offsets) {
    const candidate = nominal - offset;
    if (sameWallTime(formatLocal(formatter, candidate), target)) {
      exactCandidates.push(candidate);
    }
  }

  if (exactCandidates.length > 0) {
    return Math.min(...exactCandidates);
  }
  return firstLegalInstantAfterWallTime(formatter, target, nominal);
}

function cachedOffsets(
  formatter: Intl.DateTimeFormat,
  cache: Map<number, Set<number>>,
  target: LocalDateTime,
): Set<number> {
  const dateKey = wallTimeKey({ ...target, hour: 0, minute: 0 });
  let offsets = cache.get(dateKey);
  if (offsets === undefined) {
    offsets = collectOffsets(formatter, dateKey);
    cache.set(dateKey, offsets);
  }
  return offsets;
}

function utcLocalTime(timestamp: number): LocalDateTime {
  const date = new Date(timestamp);
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
    hour: date.getUTCHours(),
    minute: date.getUTCMinutes(),
    second: date.getUTCSeconds(),
  };
}

function matchesDay(
  schedule: ParsedSchedule,
  date: { year: number; month: number; day: number },
): boolean {
  const domMatch = schedule.dayOfMonth.values.includes(date.day);
  const dowMatch = schedule.dayOfWeek.values.includes(dayOfWeek(date.year, date.month, date.day));
  if (schedule.dayOfMonth.wildcard && schedule.dayOfWeek.wildcard) {
    return true;
  }
  if (schedule.dayOfMonth.wildcard) {
    return dowMatch;
  }
  if (schedule.dayOfWeek.wildcard) {
    return domMatch;
  }
  return domMatch || dowMatch;
}

export function parseScheduleCron(expression: string, timeZone: string): Schedule {
  if (typeof expression !== "string" || expression.trim().length === 0) {
    invalid("expression is empty");
  }
  if (typeof timeZone !== "string" || timeZone.length === 0) {
    throw new Error("Invalid IANA time zone: empty value");
  }

  const schedule = parseExpression(expression);
  const formatter = createFormatter(timeZone);
  const isUtc = formatter.resolvedOptions().timeZone === "UTC";
  const offsetCache = new Map<number, Set<number>>();

  return {
    next(after: number): number | null {
      if (!Number.isFinite(after)) {
        throw new Error("Invalid schedule lookup timestamp");
      }

      const start = isUtc ? utcLocalTime(after) : formatLocal(formatter, after);
      const endYear = start.year + SEARCH_YEARS;
      let date = { year: start.year, month: start.month, day: start.day };

      while (date.year < endYear) {
        if (schedule.month.values.includes(date.month) && matchesDay(schedule, date)) {
          for (const hour of schedule.hour.values) {
            for (const minute of schedule.minute.values) {
              if (
                date.year === start.year &&
                date.month === start.month &&
                date.day === start.day &&
                (hour < start.hour || (hour === start.hour && minute <= start.minute))
              ) {
                continue;
              }

              const target = { ...date, hour, minute, second: 0 };
              const dueAt = isUtc
                ? wallTimeKey(target)
                : resolveWallTime(formatter, target, cachedOffsets(formatter, offsetCache, target));
              if (dueAt !== null && dueAt > after) {
                return dueAt;
              }
            }
          }
        }
        date = addCalendarDays(date, 1);
      }
      return null;
    },
  };
}

export function scheduleTimerDelay(dueAt: number, now: number): number {
  const delta = dueAt - now;
  if (Number.isNaN(delta)) {
    return 0;
  }
  return Math.max(0, Math.min(30_000, delta));
}
