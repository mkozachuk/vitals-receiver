import Database from "better-sqlite3";
import { z } from "zod";
import { ASLEEP_VALUES, localDay, SLEEP_TYPE } from "./dashboard.js";
import { CATALOG, WORKOUT_TYPE } from "./fitness.js";
import { resolveDays, type SourceDayRow } from "./sources.js";

/**
 * The four MCP tools over the store, and the read-only handle they run on.
 *
 * Layered read-only, outermost first:
 *  1. The connection is opened read-only by SQLite itself (openReadOnly).
 *     That is the line that holds; everything below is a second opinion.
 *  2. Every statement is prepared once at startup, and each one must report
 *     `stmt.readonly === true` before the server answers anything.
 *  3. Nothing that can write is in scope: this module and the entry import the
 *     catalog, the day helpers and the source resolver, never the ingest-side
 *     store object, the credential or the listeners (a test reads the source).
 *
 * Units are returned as stored (the payload contract), with `display_unit` and
 * `scale` from CATALOG so a client can show km or % without the server
 * converting the data.
 */

export type ReadDb = Database.Database;

// --- caps: every argument and every result is bounded ---------------------
export const MAX_RAW_HOUR_SPAN_DAYS = 31;
export const MAX_DAY_SPAN_DAYS = 366;
export const MAX_METRIC_LIMIT = 500;
export const DEFAULT_METRIC_LIMIT = 200;
export const MAX_SLEEP_SPAN_DAYS = 92;
export const MAX_WORKOUT_SPAN_DAYS = 366;
export const MAX_WORKOUT_LIMIT = 200;
export const DEFAULT_WORKOUT_LIMIT = 50;
export const MAX_RESULT_CHARS = 50_000;
/** A span of N local calendar days is N x 24h +/- 1h across a DST change. */
export const DST_SLACK_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** Stored units per type, as healthd sends them (docs/payload.md, pinned catalog). */
export const STORED_UNITS: Record<string, string> = {
  HKQuantityTypeIdentifierStepCount: "count",
  HKQuantityTypeIdentifierDistanceWalkingRunning: "m",
  HKQuantityTypeIdentifierFlightsClimbed: "count",
  HKQuantityTypeIdentifierActiveEnergyBurned: "kcal",
  HKQuantityTypeIdentifierBasalEnergyBurned: "kcal",
  HKQuantityTypeIdentifierAppleExerciseTime: "min",
  HKQuantityTypeIdentifierAppleStandTime: "min",
  HKQuantityTypeIdentifierHeartRate: "count/min",
  HKQuantityTypeIdentifierRestingHeartRate: "count/min",
  HKQuantityTypeIdentifierWalkingHeartRateAverage: "count/min",
  HKQuantityTypeIdentifierHeartRateVariabilitySDNN: "ms",
  HKQuantityTypeIdentifierBodyMass: "kg",
  HKQuantityTypeIdentifierHeight: "m",
  HKQuantityTypeIdentifierBodyMassIndex: "count",
  HKQuantityTypeIdentifierBodyFatPercentage: "fraction",
  HKQuantityTypeIdentifierLeanBodyMass: "kg",
  HKQuantityTypeIdentifierOxygenSaturation: "fraction",
  HKQuantityTypeIdentifierRespiratoryRate: "count/min",
  HKQuantityTypeIdentifierVO2Max: "ml/(kg*min)",
  HKQuantityTypeIdentifierBodyTemperature: "degC",
  HKQuantityTypeIdentifierBloodPressureSystolic: "mmHg",
  HKQuantityTypeIdentifierBloodPressureDiastolic: "mmHg",
};

/** The 22 quantity types of CATALOG: sleep and workouts have their own tools. */
export const QUANTITY_TYPES = CATALOG.filter((c) => c.type !== SLEEP_TYPE && c.type !== WORKOUT_TYPE).map(
  (c) => c.type,
) as [string, ...string[]];

// --- the handle -------------------------------------------------------------

/** The only way this server opens the store. A missing file is an error, never a new store. */
export function openReadOnly(dbPath: string): ReadDb {
  return new Database(dbPath, { readonly: true, fileMustExist: true });
}

/** Throws on the first statement that could write. Run at startup, before any reply. */
export function assertReadonly(stmts: Record<string, Database.Statement>): void {
  for (const [name, stmt] of Object.entries(stmts)) {
    if (stmt.readonly !== true) throw new Error(`statement ${name} is not read-only`);
  }
}

const SOURCE_FILTER = `(@source IS NULL OR substr(source, 1, length(@source)) = @source)`;

export function prepareStatements(db: ReadDb) {
  const stmts = {
    metricRaw: db.prepare(
      `SELECT start_at, end_at, value, source FROM samples
        WHERE type = @type AND start_at >= @start AND start_at < @end AND ${SOURCE_FILTER}
        ORDER BY start_at, source, uuid LIMIT @lim`,
    ),
    metricAll: db.prepare(
      `SELECT start_at, value, source FROM samples
        WHERE type = @type AND start_at >= @start AND start_at < @end AND ${SOURCE_FILTER}
        ORDER BY start_at`,
    ),
    metricDayBySource: db.prepare(
      `SELECT date(start_at, 'localtime') AS day, source, COALESCE(SUM(value), 0) AS total, COUNT(*) AS n
         FROM samples
        WHERE type = @type AND start_at >= @start AND start_at < @end AND ${SOURCE_FILTER}
        GROUP BY day, source`,
    ),
    metricDayMean: db.prepare(
      `SELECT date(start_at, 'localtime') AS day, COUNT(*) AS n, MIN(value) AS mn, AVG(value) AS av, MAX(value) AS mx
         FROM samples
        WHERE type = @type AND start_at >= @start AND start_at < @end AND ${SOURCE_FILTER}
        GROUP BY day ORDER BY day`,
    ),
    sleep: db.prepare(
      `SELECT date(end_at, 'localtime') AS night, category_value AS cv, source,
              COALESCE(SUM((julianday(end_at) - julianday(start_at)) * 24.0), 0) AS hours, COUNT(*) AS n
         FROM samples
        WHERE type = @type AND end_at >= @start AND end_at < @end
        GROUP BY night, cv, source ORDER BY night`,
    ),
    workouts: db.prepare(
      `SELECT start_at, end_at, activity_type, activity_name, duration_seconds, distance_meters,
              active_energy_kcal, source
         FROM samples
        WHERE type = @type AND start_at >= @start AND start_at < @end
          AND (@activity IS NULL OR lower(activity_name) = lower(@activity) OR CAST(activity_type AS TEXT) = @activity)
        ORDER BY start_at, source, uuid LIMIT @lim`,
    ),
    inventory: db.prepare(
      `SELECT type, COUNT(*) AS n, MIN(start_at) AS first, MAX(start_at) AS last FROM samples GROUP BY type`,
    ),
  };
  assertReadonly(stmts);
  return stmts;
}

export type Statements = ReturnType<typeof prepareStatements>;

export interface ToolContext {
  db: ReadDb;
  stmts: Statements;
  /** The clock for "today" (source resolution marks it partial). Tests pin it. */
  now?: () => Date;
  /** Result size cap in characters. The server uses MAX_RESULT_CHARS. */
  maxChars?: number;
  /** Source-id prefixes in priority order: which source wins a day. Default none. */
  sourcePriority?: string[];
  /** Display names by source prefix. Passed for parity with the dashboard; no output field uses them. */
  sourceNames?: Record<string, string>;
}

/** Opens nothing: takes a handle that must already be read-only, and proves it. */
export function createContext(
  db: ReadDb,
  opts: { now?: () => Date; maxChars?: number; sourcePriority?: string[]; sourceNames?: Record<string, string> } = {},
): ToolContext {
  if (db.readonly !== true) throw new Error("the tool handle must be opened read-only");
  return { db, stmts: prepareStatements(db), ...opts };
}

// --- arguments ----------------------------------------------------------------

/** A bad argument: the tool answers `isError: true` with this text, never a guess. */
export class ArgError extends Error {
  readonly arg: string;
  constructor(arg: string, message: string) {
    super(`${arg}: ${message}`);
    this.arg = arg;
  }
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?([Zz]|[+-]\d{2}:\d{2})?$/;

function validCalendarDate(y: number, m: number, d: number): boolean {
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

/**
 * RFC 3339 with an offset, or YYYY-MM-DD = the receiver-local calendar day:
 * its local midnight as a start, the next day's local midnight as an end.
 */
export function parseTime(arg: string, value: string, edge: "start" | "end"): Date {
  const date = DATE_RE.exec(value);
  if (date !== null) {
    const [y, m, d] = [Number(date[1]), Number(date[2]), Number(date[3])];
    if (!validCalendarDate(y, m, d)) throw new ArgError(arg, `not a calendar date: ${JSON.stringify(value)}`);
    return new Date(y, m - 1, d + (edge === "end" ? 1 : 0));
  }
  const dt = DATETIME_RE.exec(value);
  if (dt === null) {
    throw new ArgError(arg, `expected an RFC 3339 date-time with offset or YYYY-MM-DD, got ${JSON.stringify(value)}`);
  }
  if (dt[8] === undefined) {
    throw new ArgError(arg, `date-time without an offset is ambiguous; add Z or +hh:mm (got ${JSON.stringify(value)})`);
  }
  const [y, m, d, hh, mm, ss] = [1, 2, 3, 4, 5, 6].map((i) => Number(dt[i]));
  const offset = dt[8].toUpperCase();
  const offsetOk = offset === "Z" || (Number(offset.slice(1, 3)) <= 23 && Number(offset.slice(4, 6)) <= 59);
  if (!validCalendarDate(y as number, m as number, d as number) || (hh as number) > 23 || (mm as number) > 59 ||
    (ss as number) > 59 || !offsetOk) {
    throw new ArgError(arg, `out-of-range date-time: ${JSON.stringify(value)}`);
  }
  const ms = Date.parse(value.toUpperCase());
  if (Number.isNaN(ms)) throw new ArgError(arg, `unparsable date-time: ${JSON.stringify(value)}`);
  return new Date(ms);
}

export function parseRange(
  startRaw: string,
  endRaw: string,
  capDays: number,
  capName: string,
): { start: Date; end: Date } {
  const start = parseTime("start", startRaw, "start");
  const end = parseTime("end", endRaw, "end");
  if (end.getTime() <= start.getTime()) {
    throw new ArgError("end", `must be after start (start ${start.toISOString()}, end ${end.toISOString()})`);
  }
  const span = end.getTime() - start.getTime();
  if (span > capDays * DAY_MS + DST_SLACK_MS) {
    throw new ArgError(
      "end",
      `span of ${(span / DAY_MS).toFixed(2)} days exceeds ${capName} = ${capDays} days; narrow the range`,
    );
  }
  return { start, end };
}

const timeArg = (what: string) =>
  z
    .string()
    .max(32)
    .describe(`${what}. RFC 3339 date-time with offset (Z or +hh:mm), or YYYY-MM-DD = receiver-local calendar day`);

export const queryMetricInput = z.strictObject({
  metric: z.enum(QUANTITY_TYPES).describe("HealthKit quantity type identifier"),
  start: timeArg("Inclusive start"),
  end: timeArg("Exclusive end (a YYYY-MM-DD end includes that whole day)"),
  bucket: z
    .enum(["raw", "hour", "day"])
    .default("day")
    .describe(`raw and hour: span <= ${MAX_RAW_HOUR_SPAN_DAYS} days; day: span <= ${MAX_DAY_SPAN_DAYS} days`),
  source: z.string().min(1).max(200).optional().describe("Optional source-id prefix filter"),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_METRIC_LIMIT, `at most ${MAX_METRIC_LIMIT} (MAX_METRIC_LIMIT)`)
    .default(DEFAULT_METRIC_LIMIT)
    .describe("Rows per page; past it the result says truncated and gives next_start"),
});

export const querySleepInput = z.strictObject({
  start: timeArg("Inclusive start (nights are filed under the local day of waking)"),
  end: timeArg(`Exclusive end; span <= ${MAX_SLEEP_SPAN_DAYS} days`),
});

export const listWorkoutsInput = z.strictObject({
  start: timeArg("Inclusive start"),
  end: timeArg(`Exclusive end; span <= ${MAX_WORKOUT_SPAN_DAYS} days`),
  activity: z.string().min(1).max(64).optional().describe("Activity name (e.g. running) or numeric activity type"),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_WORKOUT_LIMIT, `at most ${MAX_WORKOUT_LIMIT} (MAX_WORKOUT_LIMIT)`)
    .default(DEFAULT_WORKOUT_LIMIT)
    .describe("Rows per page; past it the result says truncated and gives next_start"),
});

export const listMetricsInput = z.strictObject({});

// --- paging and the size cap ----------------------------------------------------

export interface Paged<T> {
  rows: T[];
  truncated: boolean;
  next_start?: string;
}

/**
 * Keep rows[0..k) and point next_start at rows[k]. Rows sharing next_start's
 * key are left for the next page, so paging never returns a row twice; when
 * every kept row shares it (more rows at one instant than fit), they are kept
 * and next_start steps 1 ms past that instant.
 */
function cutAt<T>(rows: T[], k: number, key: (row: T) => string): { rows: T[]; next_start: string } {
  const next = key(rows[k] as T);
  const kept = rows.slice(0, k).filter((r) => key(r) < next);
  if (kept.length > 0 || k === 0) return { rows: kept, next_start: next };
  const ms = Date.parse(next);
  return { rows: rows.slice(0, k), next_start: Number.isNaN(ms) ? next : new Date(ms + 1).toISOString() };
}

/** First `limit` rows; `rows` must hold up to limit + 1 so a cut is visible. */
export function pageRows<T>(rows: T[], limit: number, key: (row: T) => string): Paged<T> {
  if (rows.length <= limit) return { rows, truncated: false };
  return { ...cutAt(rows, limit, key), truncated: true };
}

/** Cuts rows until JSON.stringify(result) fits `maxChars`; says so with truncated + next_start. */
export function fitToSize<R extends Paged<unknown>>(
  result: R,
  key: (row: R["rows"][number]) => string,
  maxChars = MAX_RESULT_CHARS,
): R {
  const size = (r: R): number => JSON.stringify(r).length;
  if (size(result) <= maxChars || result.rows.length === 0) return result;
  const build = (k: number): R => ({ ...result, ...cutAt(result.rows, k, key), truncated: true });
  let lo = 0;
  let hi = result.rows.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (size(build(mid)) <= maxChars) lo = mid;
    else hi = mid - 1;
  }
  return build(lo);
}

// --- the tools ----------------------------------------------------------------

const CATALOG_BY_TYPE = new Map(CATALOG.map((c) => [c.type, c]));

/** The IANA zone the day and hour buckets are cut in: the receiver's own. */
export function receiverZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

const r4 = (x: number): number => Math.round(x * 1e4) / 1e4;
const r3 = (x: number): number => Math.round(x * 1e3) / 1e3;

/** Start of the receiver-local clock hour holding `iso`, as a UTC instant. Floors
 *  the instant rather than rebuilding a wall time, so the repeated hour of a DST
 *  change stays two buckets and half-hour zones cut on their own hours. */
export function localHourStart(iso: string): string {
  const d = new Date(iso);
  return new Date(d.getTime() - ((d.getMinutes() * 60 + d.getSeconds()) * 1000 + d.getMilliseconds())).toISOString();
}

function localMidnight(day: string): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(y as number, (m as number) - 1, d as number).toISOString();
}

type Row = Record<string, unknown>;

function queryMetric(ctx: ToolContext, a: z.output<typeof queryMetricInput>): object {
  const day = a.bucket === "day";
  const { start, end } = parseRange(
    a.start,
    a.end,
    day ? MAX_DAY_SPAN_DAYS : MAX_RAW_HOUR_SPAN_DAYS,
    day ? "MAX_DAY_SPAN_DAYS" : "MAX_RAW_HOUR_SPAN_DAYS",
  );
  const entry = CATALOG_BY_TYPE.get(a.metric);
  if (entry === undefined) throw new ArgError("metric", `unknown metric ${a.metric}`);
  const params = { type: a.metric, start: start.toISOString(), end: end.toISOString(), source: a.source ?? null };
  let rows: Row[];
  let key: (r: Row) => string;

  if (a.bucket === "raw") {
    rows = ctx.stmts.metricRaw.all({ ...params, lim: a.limit + 1 }) as Row[];
    key = (r) => String(r.start_at);
  } else if (a.bucket === "hour") {
    const raw = ctx.stmts.metricAll.all(params) as { start_at: string; value: number; source: string }[];
    const buckets = new Map<string, { bucket_start: string; source?: string; n: number; sum: number; min: number; max: number }>();
    for (const s of raw) {
      const hour = localHourStart(s.start_at);
      // Cumulative types stay per source: two devices on one walk are never added.
      const k = entry.cumulative ? `${hour}\u0000${s.source}` : hour;
      const b = buckets.get(k);
      if (b === undefined) {
        buckets.set(k, {
          bucket_start: hour,
          ...(entry.cumulative ? { source: s.source } : {}),
          n: 1,
          sum: s.value,
          min: s.value,
          max: s.value,
        });
      } else {
        b.n += 1;
        b.sum += s.value;
        b.min = Math.min(b.min, s.value);
        b.max = Math.max(b.max, s.value);
      }
    }
    rows = [...buckets.values()]
      .sort((x, y) => (x.bucket_start < y.bucket_start ? -1 : x.bucket_start > y.bucket_start ? 1 : (x.source ?? "") < (y.source ?? "") ? -1 : 1))
      .map((b) =>
        entry.cumulative
          ? { bucket_start: b.bucket_start, source: b.source, n: b.n, sum: r4(b.sum) }
          : { bucket_start: b.bucket_start, n: b.n, min: b.min, mean: r4(b.sum / b.n), max: b.max },
      );
    key = (r) => String(r.bucket_start);
  } else if (entry.cumulative) {
    const bySource = ctx.stmts.metricDayBySource.all(params) as SourceDayRow[];
    const axis = [...new Set(bySource.map((r) => r.day))].sort();
    const today = localDay(ctx.now?.() ?? new Date());
    rows = resolveDays(bySource, axis, today, ctx.sourcePriority ?? [], ctx.sourceNames ?? {})
      .filter((p) => p.present)
      .map((p) => ({
        day: p.day,
        bucket_start: localMidnight(p.day),
        partial: p.partial,
        n: p.samples,
        sum: r4(p.value),
        source: p.source,
        alternatives: p.alternatives.map((alt) => ({ source: alt.source, n: alt.samples, sum: r4(alt.value) })),
      }));
    key = (r) => String(r.bucket_start);
  } else {
    const means = ctx.stmts.metricDayMean.all(params) as { day: string; n: number; mn: number; av: number; mx: number }[];
    rows = means.map((r) => ({
      day: r.day,
      bucket_start: localMidnight(r.day),
      n: r.n,
      min: r.mn,
      mean: r4(r.av),
      max: r.mx,
    }));
    key = (r) => String(r.bucket_start);
  }

  const result = {
    metric: a.metric,
    unit: STORED_UNITS[a.metric] ?? null,
    display_unit: entry.unit,
    scale: entry.scale,
    aggregation: entry.agg,
    cumulative: entry.cumulative,
    bucket: a.bucket,
    timezone: receiverZone(),
    start: params.start,
    end: params.end,
    ...pageRows(rows, a.limit, key),
  };
  return fitToSize(result, key, ctx.maxChars);
}

const STAGE_FIELD: Record<number, "in_bed_h" | "unspecified_h" | "awake_h" | "core_h" | "deep_h" | "rem_h"> = {
  0: "in_bed_h",
  1: "unspecified_h",
  2: "awake_h",
  3: "core_h",
  4: "deep_h",
  5: "rem_h",
};

function querySleep(ctx: ToolContext, a: z.output<typeof querySleepInput>): object {
  const { start, end } = parseRange(a.start, a.end, MAX_SLEEP_SPAN_DAYS, "MAX_SLEEP_SPAN_DAYS");
  const raw = ctx.stmts.sleep.all({ type: SLEEP_TYPE, start: start.toISOString(), end: end.toISOString() }) as {
    night: string;
    cv: number | null;
    source: string;
    hours: number;
    n: number;
  }[];
  type Hours = Record<"asleep_h" | "core_h" | "deep_h" | "rem_h" | "unspecified_h" | "in_bed_h" | "awake_h", number>;
  const nights = new Map<string, { h: Hours; n: number; sources: Set<string> }>();
  for (const r of raw) {
    let acc = nights.get(r.night);
    if (acc === undefined) {
      acc = {
        h: { asleep_h: 0, core_h: 0, deep_h: 0, rem_h: 0, unspecified_h: 0, in_bed_h: 0, awake_h: 0 },
        n: 0,
        sources: new Set<string>(),
      };
      nights.set(r.night, acc);
    }
    const field = r.cv === null ? undefined : STAGE_FIELD[r.cv];
    if (field !== undefined) acc.h[field] += r.hours;
    // In bed is a state, not sleep: only 1/3/4/5 count as asleep.
    if (ASLEEP_VALUES.includes(r.cv ?? -1)) acc.h.asleep_h += r.hours;
    acc.n += r.n;
    acc.sources.add(r.source);
  }
  const rows = [...nights.entries()].map(([night, acc]) => ({
    night,
    asleep_h: r3(acc.h.asleep_h),
    core_h: r3(acc.h.core_h),
    deep_h: r3(acc.h.deep_h),
    rem_h: r3(acc.h.rem_h),
    unspecified_h: r3(acc.h.unspecified_h),
    in_bed_h: r3(acc.h.in_bed_h),
    awake_h: r3(acc.h.awake_h),
    n: acc.n,
    sources: [...acc.sources].sort(),
  }));
  const result: Paged<(typeof rows)[number]> & { timezone: string; start: string; end: string } = {
    timezone: receiverZone(),
    start: start.toISOString(),
    end: end.toISOString(),
    rows,
    truncated: false,
  };
  return fitToSize(result, (r) => r.night, ctx.maxChars);
}

function listWorkouts(ctx: ToolContext, a: z.output<typeof listWorkoutsInput>): object {
  const { start, end } = parseRange(a.start, a.end, MAX_WORKOUT_SPAN_DAYS, "MAX_WORKOUT_SPAN_DAYS");
  // Filtered on `type`, which the (type, start_at) index serves; `kind` would scan the table.
  const raw = ctx.stmts.workouts.all({
    type: WORKOUT_TYPE,
    start: start.toISOString(),
    end: end.toISOString(),
    activity: a.activity ?? null,
    lim: a.limit + 1,
  }) as {
    start_at: string;
    end_at: string;
    activity_type: number | null;
    activity_name: string | null;
    duration_seconds: number | null;
    distance_meters: number | null;
    active_energy_kcal: number | null;
    source: string;
  }[];
  const rows = raw.map((r) => ({
    start_at: r.start_at,
    end_at: r.end_at,
    activity_type: r.activity_type,
    activity_name: r.activity_name,
    duration_s: r.duration_seconds,
    distance_m: r.distance_meters,
    active_kcal: r.active_energy_kcal,
    source: r.source,
  }));
  const key = (r: { start_at: string }): string => r.start_at;
  const result = {
    timezone: receiverZone(),
    start: start.toISOString(),
    end: end.toISOString(),
    activity: a.activity ?? null,
    ...pageRows(rows, a.limit, key),
  };
  return fitToSize(result, key, ctx.maxChars);
}

function listMetrics(ctx: ToolContext): object {
  const counts = new Map(
    (ctx.stmts.inventory.all() as { type: string; n: number; first: string; last: string }[]).map((r) => [r.type, r]),
  );
  // One row per catalog type, absent ones included: "not exported" is a reading.
  const rows = CATALOG.map((c) => {
    const r = counts.get(c.type);
    return {
      type: c.type,
      group: c.group,
      kind: c.type === SLEEP_TYPE ? "category" : c.type === WORKOUT_TYPE ? "workout" : "quantity",
      unit: STORED_UNITS[c.type] ?? null,
      display_unit: c.unit,
      n: r?.n ?? 0,
      first_start_at: r?.first ?? null,
      last_start_at: r?.last ?? null,
      present: (r?.n ?? 0) > 0,
    };
  });
  const firsts = rows.map((r) => r.first_start_at).filter((v): v is string => v !== null).sort();
  const lasts = rows.map((r) => r.last_start_at).filter((v): v is string => v !== null).sort();
  // 24 bounded rows: far under MAX_RESULT_CHARS, so there is nothing to page.
  return {
    timezone: receiverZone(),
    start: firsts[0] ?? null,
    end: lasts.at(-1) ?? null,
    rows,
    truncated: false,
  };
}

// --- registry -------------------------------------------------------------------

interface ToolSpec {
  name: string;
  title: string;
  description: string;
  schema: z.ZodType;
  run: (ctx: ToolContext, args: unknown) => object;
}

function tool<S extends z.ZodType>(spec: {
  name: string;
  title: string;
  description: string;
  schema: S;
  run: (ctx: ToolContext, args: z.output<S>) => object;
}): ToolSpec {
  return { ...spec, run: (ctx, args) => spec.run(ctx, args as z.output<S>) };
}

export const TOOLS: ToolSpec[] = [
  tool({
    name: "query_metric",
    title: "Query a metric",
    description:
      "One HealthKit quantity type over a time range: raw samples, hourly or daily buckets. Cumulative types " +
      "(steps, distance, energy, ...) resolve each day to ONE winning source, never a sum across devices; the " +
      "losers are listed. Units as stored, with display_unit and scale. Totals are a floor, not a ledger.",
    schema: queryMetricInput,
    run: queryMetric,
  }),
  tool({
    name: "query_sleep",
    title: "Sleep by night",
    description:
      "Sleep per night (the local day of waking): asleep hours (core, deep, REM, unspecified), time in bed and " +
      "awake listed separately. In bed is never counted as sleep.",
    schema: querySleepInput,
    run: querySleep,
  }),
  tool({
    name: "list_workouts",
    title: "List workouts",
    description: "Workouts in a time range, oldest first, optionally one activity; pages with next_start.",
    schema: listWorkoutsInput,
    run: listWorkouts,
  }),
  tool({
    name: "list_metrics",
    title: "What is in the store",
    description:
      "Every type healthd can send (24), with sample count and first/last sample time. Absent types are listed " +
      "with n: 0, so not exported is distinguishable from no data.",
    schema: listMetricsInput,
    run: (ctx) => listMetrics(ctx),
  }),
];

export const TOOL_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

/** The input schema a client sees, derived from the zod schema that validates the call. */
export function inputSchemaOf(schema: z.ZodType): Record<string, unknown> {
  const json = z.toJSONSchema(schema, { io: "input" }) as Record<string, unknown>;
  delete json.$schema;
  return json;
}

export function listTools(): object[] {
  return TOOLS.map((t) => ({
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: inputSchemaOf(t.schema),
    annotations: TOOL_ANNOTATIONS,
  }));
}

export interface ToolResult {
  content: { type: "text"; text: string }[];
  structuredContent?: object;
  isError?: boolean;
}

function errorResult(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

function describeIssues(issues: readonly z.core.$ZodIssue[]): string {
  return issues
    .map((i) =>
      i.code === "unrecognized_keys"
        ? `unknown argument${i.keys.length === 1 ? "" : "s"}: ${i.keys.join(", ")}`
        : `${i.path.length > 0 ? i.path.map(String).join(".") : "arguments"}: ${i.message}`,
    )
    .join("; ");
}

/** undefined = no such tool (a protocol error for the caller); otherwise a tool result. */
export function callTool(ctx: ToolContext, name: string, args: unknown): ToolResult | undefined {
  const spec = TOOLS.find((t) => t.name === name);
  if (spec === undefined) return undefined;
  const parsed = spec.schema.safeParse(args ?? {});
  if (!parsed.success) return errorResult(describeIssues(parsed.error.issues));
  try {
    const out = spec.run(ctx, parsed.data);
    return { content: [{ type: "text", text: JSON.stringify(out) }], structuredContent: out };
  } catch (error) {
    if (error instanceof ArgError) return errorResult(error.message);
    return errorResult(`${name} failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}
