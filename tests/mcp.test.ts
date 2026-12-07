import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { z } from "zod";
import { generate, parseArgs } from "../scripts/demo.js";
import { localDay } from "../src/dashboard.js";
import { openDb, type Db } from "../src/db.js";
import { envelopeSchema } from "../src/envelope.js";
import { sourceSettings } from "../src/config.js";
import { buildFitness, CATALOG } from "../src/fitness.js";
import { handleLine, LATEST_PROTOCOL_VERSION } from "../src/mcp-stdio.js";
import {
  assertReadonly,
  callTool,
  createContext,
  fitToSize,
  inputSchemaOf,
  listMetricsInput,
  listTools,
  listWorkoutsInput,
  MAX_DAY_SPAN_DAYS,
  MAX_METRIC_LIMIT,
  MAX_RAW_HOUR_SPAN_DAYS,
  MAX_RESULT_CHARS,
  MAX_SLEEP_SPAN_DAYS,
  MAX_WORKOUT_LIMIT,
  MAX_WORKOUT_SPAN_DAYS,
  openReadOnly,
  queryMetricInput,
  querySleepInput,
  type ToolContext,
  type ToolResult,
} from "../src/mcp-tools.js";
import { createStore } from "../src/store.js";

/**
 * NB-927: the read-only MCP server over stdio. Every store here is a temp
 * file seeded by the demo generator with a fixed clock -- no real health data.
 * Expected numbers come from SQL on the seeding (writer) handle, never from
 * the tool's own code path.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(here, "..");
const NOW = new Date(2026, 8, 19, 19, 0, 0);
const DAYS = 40;
const DAY_MS = 86_400_000;
const STEPS = "HKQuantityTypeIdentifierStepCount";
const HR = "HKQuantityTypeIdentifierHeartRate";
const SLEEP = "HKCategoryTypeIdentifierSleepAnalysis";
const WORKOUT = "HKWorkoutTypeIdentifier";
const dayBack = (n: number): string => localDay(new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate() - n));
const FIRST_DAY = dayBack(DAYS - 1);
const TODAY = dayBack(0);
const localMidnightIso = (day: string, plus = 0): string => {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(y as number, (m as number) - 1, (d as number) + plus).toISOString();
};

let tmp: string;
let writer: Db;
let ctx: ToolContext;

/** A temp store seeded through the real store code, the way `npm run demo` does it. Returns the open writer. */
function seed(dbPath: string, argv: string[] = ["--groups=all"]): Db {
  const db = openDb(dbPath);
  const store = createStore(db, { dbPath, tokenHeader: "x-vitals-token", truncatedAfterMinutes: 60 });
  const samples = generate({ ...parseArgs(argv), days: DAYS }, NOW);
  const exportId = "DEM0FEED-0000-4000-8000-000000000001";
  const batches = Math.max(Math.ceil(samples.length / 500), 1);
  for (let i = 0; i < batches; i += 1) {
    const slice = samples.slice(i * 500, (i + 1) * 500);
    const envelope = envelopeSchema.parse({
      schemaVersion: 1,
      connectivityTest: false,
      exportId,
      generatedAt: NOW.toISOString(),
      batchSequence: i + 1,
      isFinalBatch: i === batches - 1,
      windowStart: new Date(NOW.getTime() - DAYS * DAY_MS).toISOString(),
      windowEnd: NOW.toISOString(),
      samples: slice,
    });
    const bytes = Buffer.byteLength(JSON.stringify(envelope), "utf8");
    const receivedAt = new Date(NOW.getTime() - (batches - i) * 1000).toISOString();
    store.storeBatch(envelope, slice, receivedAt, bytes);
    store.recordDelivery({
      receivedAt,
      remoteAddr: "192.0.2.10",
      method: "POST",
      path: "/ingest",
      status: 200,
      bytes,
      sampleCount: slice.length,
      storedCount: slice.length,
      outcome: "export",
      exportId,
      batchSequence: i + 1,
    });
  }
  return db;
}

function call(name: string, args: unknown, c: ToolContext = ctx): ToolResult {
  const r = callTool(c, name, args);
  assert.ok(r !== undefined, `tool ${name} exists`);
  return r;
}

type Out = Record<string, any>;

function ok(name: string, args: unknown, c: ToolContext = ctx): Out {
  const r = call(name, args, c);
  assert.notEqual(r.isError, true, r.content[0]?.text);
  assert.equal(r.content.length, 1);
  assert.deepEqual(JSON.parse(r.content[0]?.text ?? "null"), r.structuredContent, "text block = structuredContent");
  return r.structuredContent as Out;
}

function fails(name: string, args: unknown, pattern: RegExp): string {
  const r = call(name, args);
  assert.equal(r.isError, true, `expected isError for ${JSON.stringify(args)}`);
  const text = r.content[0]?.text ?? "";
  assert.match(text, pattern);
  return text;
}

const close = (a: number, b: number, eps = 1e-3): void => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vitals-mcp-"));
  writer = seed(path.join(tmp, "main.db"));
  ctx = createContext(openReadOnly(path.join(tmp, "main.db")), { now: () => NOW });
});

after(() => {
  ctx.db.close();
  writer.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("MCP tools (M1)", () => {
  it("lists exactly four read-only tools whose input schemas are derived from the zod validators", () => {
    const tools = listTools() as Out[];
    assert.deepEqual(
      tools.map((t) => t.name),
      ["query_metric", "query_sleep", "list_workouts", "list_metrics"],
    );
    const validators = [queryMetricInput, querySleepInput, listWorkoutsInput, listMetricsInput];
    tools.forEach((t, i) => {
      assert.equal(t.inputSchema.type, "object");
      assert.equal(t.inputSchema.additionalProperties, false);
      assert.equal(t.annotations.readOnlyHint, true);
      const own = z.toJSONSchema(validators[i] as z.ZodType, { io: "input" }) as Out;
      delete own.$schema;
      assert.deepEqual(t.inputSchema, own, `${t.name}: one source of truth`);
      assert.deepEqual(t.inputSchema, inputSchemaOf(validators[i] as z.ZodType));
    });
    const [metric, sleep, workouts] = tools.map((t) => t.inputSchema.properties) as Out[];
    const quantities = CATALOG.filter((c) => c.type !== SLEEP && c.type !== WORKOUT).map((c) => c.type);
    assert.equal(quantities.length, 22);
    assert.deepEqual(metric?.metric.enum, quantities);
    for (const p of [metric, sleep, workouts]) {
      assert.equal(p?.start.maxLength, 32);
      assert.equal(p?.end.maxLength, 32);
    }
    assert.equal(metric?.source.maxLength, 200);
    assert.deepEqual(metric?.bucket.enum, ["raw", "hour", "day"]);
    assert.deepEqual([metric?.limit.minimum, metric?.limit.maximum], [1, MAX_METRIC_LIMIT]);
    assert.equal(workouts?.activity.maxLength, 64);
    assert.deepEqual([workouts?.limit.minimum, workouts?.limit.maximum], [1, MAX_WORKOUT_LIMIT]);
  });

  it("query_metric day: cumulative steps resolve each day to one source, never a sum across devices", () => {
    const out = ok("query_metric", { metric: STEPS, start: FIRST_DAY, end: TODAY, bucket: "day", limit: 500 });
    const groups = writer
      .prepare(
        `SELECT date(start_at, 'localtime') AS day, source, SUM(value) AS total, COUNT(*) AS n
           FROM samples WHERE type = ? GROUP BY day, source`,
      )
      .all(STEPS) as { day: string; source: string; total: number; n: number }[];
    const byDay = new Map<string, typeof groups>();
    for (const g of groups) byDay.set(g.day, [...(byDay.get(g.day) ?? []), g]);
    assert.equal(out.rows.length, byDay.size);
    assert.equal(out.unit, (writer.prepare(`SELECT DISTINCT unit FROM samples WHERE type = ?`).pluck().get(STEPS)));
    assert.deepEqual([out.unit, out.display_unit, out.aggregation, out.cumulative], ["count", "steps", "sum", true]);
    assert.equal(out.truncated, false);
    for (const row of out.rows) {
      const cands = (byDay.get(row.day) ?? []).sort((a, b) => b.total - a.total || (a.source < b.source ? -1 : 1));
      const winner = cands[0];
      assert.ok(winner !== undefined, row.day);
      close(row.sum, winner.total);
      assert.equal(row.n, winner.n);
      assert.equal(row.source, winner.source);
      assert.equal(row.alternatives.length, cands.length - 1);
      assert.equal(row.bucket_start, localMidnightIso(row.day));
      assert.ok(row.sum < cands.reduce((acc, c) => acc + c.total, 0), "two devices, never added");
    }
  });

  it("query_metric raw: pages with next_start and returns every row exactly once", () => {
    const start = dayBack(2);
    const want = writer
      .prepare(`SELECT start_at FROM samples WHERE type = ? AND start_at >= ? AND start_at < ? ORDER BY start_at`)
      .pluck()
      .all(HR, localMidnightIso(start), localMidnightIso(TODAY, 1)) as string[];
    assert.ok(want.length > 100);
    const first = ok("query_metric", { metric: HR, start, end: TODAY, bucket: "raw", limit: 50 });
    assert.equal(first.rows.length, 50);
    assert.equal(first.truncated, true);
    assert.equal(first.next_start, want[50]);
    assert.equal(first.unit, writer.prepare(`SELECT DISTINCT unit FROM samples WHERE type = ?`).pluck().get(HR));
    const seen: string[] = [];
    let cursor: string | undefined = start;
    for (let page = 0; cursor !== undefined && page < 20; page += 1) {
      const out = ok("query_metric", { metric: HR, start: cursor, end: TODAY, bucket: "raw", limit: 50 });
      seen.push(...out.rows.map((r: Out) => r.start_at as string));
      cursor = out.next_start;
    }
    assert.deepEqual(seen, want);
  });

  it("query_metric hour: mean types by local hour, cumulative types by (hour, source)", () => {
    const start = dayBack(1);
    const range = [localMidnightIso(start), localMidnightIso(TODAY, 1)];
    const hr = ok("query_metric", { metric: HR, start, end: TODAY, bucket: "hour", limit: 500 });
    const hours = writer
      .prepare(
        `SELECT COUNT(DISTINCT strftime('%Y-%m-%d %H', start_at, 'localtime')) FROM samples
          WHERE type = ? AND start_at >= ? AND start_at < ?`,
      )
      .pluck()
      .get(HR, ...range);
    const count = writer
      .prepare(`SELECT COUNT(*) FROM samples WHERE type = ? AND start_at >= ? AND start_at < ?`)
      .pluck()
      .get(HR, ...range);
    assert.equal(hr.rows.length, hours);
    assert.equal(hr.rows.reduce((a: number, r: Out) => a + r.n, 0), count);
    assert.ok(hr.rows.every((r: Out) => r.min <= r.mean && r.mean <= r.max && r.source === undefined));
    const steps = ok("query_metric", { metric: STEPS, start, end: TODAY, bucket: "hour", limit: 500 });
    const pairs = writer
      .prepare(
        `SELECT COUNT(*) FROM (SELECT 1 FROM samples WHERE type = ? AND start_at >= ? AND start_at < ?
          GROUP BY strftime('%Y-%m-%d %H', start_at, 'localtime'), source)`,
      )
      .pluck()
      .get(STEPS, ...range);
    assert.equal(steps.rows.length, pairs);
    assert.ok(steps.rows.every((r: Out) => typeof r.source === "string" && typeof r.sum === "number"));
  });

  it("query_metric day: mean types aggregate across sources; units and scale come from the catalog", () => {
    const mass = ok("query_metric", { metric: "HKQuantityTypeIdentifierBodyMass", start: FIRST_DAY, end: TODAY });
    const want = writer
      .prepare(
        `SELECT date(start_at, 'localtime') AS day, AVG(value) AS av, COUNT(*) AS n FROM samples
          WHERE type = 'HKQuantityTypeIdentifierBodyMass' GROUP BY day ORDER BY day`,
      )
      .all() as { day: string; av: number; n: number }[];
    assert.equal(mass.rows.length, want.length);
    mass.rows.forEach((r: Out, i: number) => {
      assert.equal(r.day, want[i]?.day);
      close(r.mean, want[i]?.av ?? NaN);
    });
    assert.deepEqual([mass.unit, mass.aggregation, mass.cumulative], ["kg", "mean", false]);
    const dist = ok("query_metric", { metric: "HKQuantityTypeIdentifierDistanceWalkingRunning", start: TODAY, end: TODAY });
    assert.deepEqual([dist.unit, dist.display_unit, dist.scale], ["m", "km", 0.001]);
    assert.equal(dist.timezone, Intl.DateTimeFormat().resolvedOptions().timeZone);
  });

  it("query_metric source: a prefix filter keeps only that device", () => {
    const out = ok("query_metric", { metric: STEPS, start: TODAY, end: TODAY, bucket: "raw", source: "com.example" });
    const n = writer
      .prepare(`SELECT COUNT(*) FROM samples WHERE type = ? AND source = 'com.example.watch' AND start_at >= ? AND start_at < ?`)
      .pluck()
      .get(STEPS, localMidnightIso(TODAY), localMidnightIso(TODAY, 1));
    assert.ok((n as number) > 0);
    assert.equal(out.rows.length, n);
    assert.ok(out.rows.every((r: Out) => r.source === "com.example.watch"));
  });

  it("time arguments: offset or local day only; anything else is an isError naming the argument", () => {
    const base = { metric: HR, bucket: "raw" };
    fails("query_metric", { ...base, start: "2026-09-19T08:00:00", end: TODAY }, /^start: .*offset/);
    fails("query_metric", { ...base, start: TODAY, end: "2026-09-19T08:00:00.000" }, /^end: .*offset/);
    fails("query_metric", { ...base, start: TODAY, end: dayBack(1) }, /^end: must be after start/);
    fails("query_metric", { ...base, start: "2026-09-19T10:00:00Z", end: "2026-09-19T10:00:00Z" }, /^end: must be after/);
    fails("query_metric", { ...base, start: "2026-02-30", end: TODAY }, /^start: not a calendar date/);
    fails("query_metric", { ...base, start: "2026-09-19T25:00:00Z", end: TODAY }, /^start: out-of-range/);
    fails("query_metric", { ...base, start: "2026-09-19T10:00:00+24:00", end: TODAY }, /^start: out-of-range/);
    fails("query_metric", { ...base, start: "yesterday", end: TODAY }, /^start: expected an RFC 3339/);
    fails("query_metric", { ...base, start: "2026-09-19T10:00:00.000000000+02:00x", end: TODAY }, /^start:/);
    fails("query_metric", { ...base, start: TODAY, end: TODAY, colour: "red" }, /unknown argument: colour/);
    fails("query_metric", { ...base, metric: SLEEP, start: TODAY, end: TODAY }, /^metric:/);
    fails("query_metric", { ...base, start: TODAY, end: TODAY, limit: 0 }, /^limit:/);
    fails("query_metric", { ...base, start: TODAY, end: TODAY, limit: 2.5 }, /^limit:/);
    fails("query_metric", { ...base, start: TODAY, end: TODAY, bucket: "week" }, /^bucket:/);
    fails("query_metric", { ...base, start: TODAY, end: TODAY, source: "x".repeat(201) }, /^source:/);
    fails("query_metric", { ...base, start: TODAY, end: TODAY, source: "" }, /^source:/);
    fails("list_workouts", { start: TODAY, end: TODAY, activity: "x".repeat(65) }, /^activity:/);
    fails("query_metric", "not an object", /^arguments:/);
    fails("list_metrics", { anything: 1 }, /unknown argument: anything/);

    const offset = ok("query_metric", { ...base, start: "2026-09-19T00:00:00+02:00", end: "2026-09-19T06:30:00-04:00" });
    assert.equal(offset.start, "2026-09-18T22:00:00.000Z");
    assert.equal(offset.end, "2026-09-19T10:30:00.000Z");
    const day = ok("query_metric", { ...base, start: dayBack(1), end: dayBack(1) });
    assert.equal(day.start, localMidnightIso(dayBack(1)), "local midnight");
    assert.equal(day.end, localMidnightIso(dayBack(1), 1), "exclusive: the next local midnight");
  });

  it("query_sleep: per night of waking, asleep = 1/3/4/5, in bed and awake never counted as sleep", () => {
    const out = ok("query_sleep", { start: FIRST_DAY, end: TODAY });
    const want = writer
      .prepare(
        `SELECT date(end_at, 'localtime') AS night,
                SUM(CASE WHEN category_value IN (1, 3, 4, 5) THEN (julianday(end_at) - julianday(start_at)) * 24 ELSE 0 END) AS asleep,
                SUM(CASE WHEN category_value = 0 THEN (julianday(end_at) - julianday(start_at)) * 24 ELSE 0 END) AS in_bed,
                SUM(CASE WHEN category_value = 2 THEN (julianday(end_at) - julianday(start_at)) * 24 ELSE 0 END) AS awake,
                COUNT(*) AS n
           FROM samples WHERE type = ? AND end_at >= ? AND end_at < ?
          GROUP BY night ORDER BY night`,
      )
      .all(SLEEP, localMidnightIso(FIRST_DAY), localMidnightIso(TODAY, 1)) as Out[];
    assert.ok(want.length >= DAYS - 1);
    assert.equal(out.rows.length, want.length);
    out.rows.forEach((r: Out, i: number) => {
      const w = want[i] as Out;
      assert.equal(r.night, w.night);
      close(r.asleep_h, w.asleep, 2e-3);
      close(r.in_bed_h, w.in_bed, 2e-3);
      close(r.awake_h, w.awake, 2e-3);
      close(r.asleep_h, r.core_h + r.deep_h + r.rem_h + r.unspecified_h, 5e-3);
      assert.equal(r.n, w.n);
      assert.deepEqual(r.sources, ["com.example.watch"]);
    });
    assert.equal(out.timezone, Intl.DateTimeFormat().resolvedOptions().timeZone);
  });

  it("list_workouts: workouts by type in range, activity filter, paging with next_start", () => {
    const range = [localMidnightIso(FIRST_DAY), localMidnightIso(TODAY, 1)];
    const want = writer
      .prepare(
        `SELECT start_at, duration_seconds, activity_name FROM samples
          WHERE type = ? AND start_at >= ? AND start_at < ? ORDER BY start_at`,
      )
      .all(WORKOUT, ...range) as { start_at: string; duration_seconds: number; activity_name: string }[];
    assert.ok(want.length > 5);
    const all = ok("list_workouts", { start: FIRST_DAY, end: TODAY, limit: MAX_WORKOUT_LIMIT });
    assert.equal(all.rows.length, want.length);
    assert.equal(all.truncated, false);
    all.rows.forEach((r: Out, i: number) => {
      assert.equal(r.start_at, want[i]?.start_at);
      assert.equal(r.duration_s, want[i]?.duration_seconds);
      assert.deepEqual(Object.keys(r), [
        "start_at", "end_at", "activity_type", "activity_name", "duration_s", "distance_m", "active_kcal", "source",
      ]);
    });
    const page = ok("list_workouts", { start: FIRST_DAY, end: TODAY, limit: 3 });
    assert.equal(page.rows.length, 3);
    assert.equal(page.truncated, true);
    assert.equal(page.next_start, want[3]?.start_at);
    const counts = new Map<string, number>();
    for (const w of want) counts.set(w.activity_name, (counts.get(w.activity_name) ?? 0) + 1);
    for (const [name, n] of counts) {
      assert.equal(ok("list_workouts", { start: FIRST_DAY, end: TODAY, activity: name, limit: 200 }).rows.length, n);
    }
    const runningType = ok("list_workouts", { start: FIRST_DAY, end: TODAY, activity: "37", limit: 200 });
    assert.equal(runningType.rows.length, counts.get("running") ?? 0);
  });

  it("list_metrics: one row per catalog type (24), absent types listed with n: 0", () => {
    const out = ok("list_metrics", {});
    assert.equal(out.rows.length, 24);
    assert.deepEqual(out.rows.map((r: Out) => r.type), CATALOG.map((c) => c.type));
    const counts = new Map(
      (writer.prepare(`SELECT type, COUNT(*) AS n, MIN(unit) AS unit FROM samples GROUP BY type`).all() as Out[]).map(
        (r) => [r.type, r],
      ),
    );
    for (const r of out.rows) {
      const w = counts.get(r.type);
      assert.equal(r.n, w?.n ?? 0, r.type);
      assert.equal(r.present, w !== undefined);
      if (w?.unit !== undefined && w.unit !== null) assert.equal(r.unit, w.unit, r.type);
    }
    const bp = out.rows.find((r: Out) => r.type === "HKQuantityTypeIdentifierBloodPressureSystolic");
    assert.deepEqual([bp.n, bp.present, bp.first_start_at], [0, false, null]);
    assert.equal(out.rows.find((r: Out) => r.type === SLEEP).kind, "category");
    assert.ok(JSON.stringify(out).length < MAX_RESULT_CHARS);
  });
});

describe("caps (M2): at the cap succeeds, cap + 1 is an isError naming it", () => {
  const T0 = Date.parse("2026-01-10T00:00:00Z");
  const span = (days: number): { start: string; end: string } => ({
    start: new Date(T0).toISOString(),
    end: new Date(T0 + days * DAY_MS).toISOString(),
  });

  it("query_metric raw and hour span <= MAX_RAW_HOUR_SPAN_DAYS", () => {
    for (const bucket of ["raw", "hour"]) {
      ok("query_metric", { metric: HR, bucket, ...span(MAX_RAW_HOUR_SPAN_DAYS) });
      fails("query_metric", { metric: HR, bucket, ...span(MAX_RAW_HOUR_SPAN_DAYS + 1) }, /^end: .*MAX_RAW_HOUR_SPAN_DAYS = 31/);
    }
  });

  it("query_metric day span <= MAX_DAY_SPAN_DAYS", () => {
    ok("query_metric", { metric: STEPS, bucket: "day", ...span(MAX_DAY_SPAN_DAYS) });
    fails("query_metric", { metric: STEPS, bucket: "day", ...span(MAX_DAY_SPAN_DAYS + 1) }, /^end: .*MAX_DAY_SPAN_DAYS = 366/);
  });

  it("query_metric limit <= MAX_METRIC_LIMIT", () => {
    ok("query_metric", { metric: HR, bucket: "raw", start: TODAY, end: TODAY, limit: MAX_METRIC_LIMIT });
    fails("query_metric", { metric: HR, bucket: "raw", start: TODAY, end: TODAY, limit: MAX_METRIC_LIMIT + 1 }, /^limit: .*MAX_METRIC_LIMIT/);
  });

  it("query_sleep span <= MAX_SLEEP_SPAN_DAYS", () => {
    ok("query_sleep", span(MAX_SLEEP_SPAN_DAYS));
    fails("query_sleep", span(MAX_SLEEP_SPAN_DAYS + 1), /^end: .*MAX_SLEEP_SPAN_DAYS = 92/);
  });

  it("list_workouts span <= MAX_WORKOUT_SPAN_DAYS", () => {
    ok("list_workouts", span(MAX_WORKOUT_SPAN_DAYS));
    fails("list_workouts", span(MAX_WORKOUT_SPAN_DAYS + 1), /^end: .*MAX_WORKOUT_SPAN_DAYS = 366/);
  });

  it("list_workouts limit <= MAX_WORKOUT_LIMIT", () => {
    ok("list_workouts", { ...span(10), limit: MAX_WORKOUT_LIMIT });
    fails("list_workouts", { ...span(10), limit: MAX_WORKOUT_LIMIT + 1 }, /^limit: .*MAX_WORKOUT_LIMIT/);
  });

  it("a result over MAX_RESULT_CHARS is cut to fit and says truncated, with next_start", () => {
    const rows = Array.from({ length: 600 }, (_, i) => ({
      start_at: new Date(T0 + i * 60_000).toISOString(),
      value: i,
      source: `com.example.${"x".repeat(60)}`,
    }));
    const result: { timezone: string; end: string; rows: typeof rows; truncated: boolean; next_start?: string } = {
      timezone: "UTC",
      end: "2026-01-11T00:00:00.000Z",
      rows,
      truncated: false,
    };
    assert.ok(JSON.stringify(result).length >= MAX_RESULT_CHARS + 1, "untruncated is over the cap");
    const fitted = fitToSize(result, (r) => r.start_at, MAX_RESULT_CHARS);
    const size = JSON.stringify(fitted).length;
    assert.ok(size <= MAX_RESULT_CHARS, `${size}`);
    assert.equal(fitted.truncated, true);
    assert.equal(fitted.next_start, rows[fitted.rows.length]?.start_at);
    assert.ok(fitted.rows.length > 300);
    const small = { ...result, rows: rows.slice(0, 10) };
    assert.equal(fitToSize(small, (r) => r.start_at, MAX_RESULT_CHARS), small, "under the cap: untouched");

    // The real tool on the server's cap: 500 raw heart-rate rows serialize past 50,000 characters.
    const args = { metric: HR, bucket: "raw", start: dayBack(14), end: TODAY, limit: MAX_METRIC_LIMIT };
    const unbounded = ok("query_metric", args, { ...ctx, maxChars: Number.POSITIVE_INFINITY });
    assert.ok(JSON.stringify(unbounded).length >= MAX_RESULT_CHARS + 1, "the uncut result is over the cap");
    const capped = ok("query_metric", args);
    assert.ok(JSON.stringify(capped).length <= MAX_RESULT_CHARS);
    assert.equal(capped.truncated, true);
    assert.equal(capped.next_start, unbounded.rows[capped.rows.length]?.start_at);
  });
});

describe("read-only (M3)", () => {
  it("a missing store is an error, and the file is not created", () => {
    const missing = path.join(tmp, "absent", "nope.db");
    assert.throws(() => openReadOnly(missing));
    assert.equal(fs.existsSync(missing), false);
    assert.throws(() => openReadOnly(path.join(tmp, "nope.db")));
    assert.equal(fs.existsSync(path.join(tmp, "nope.db")), false);
  });

  it("startup refuses a writable handle and any statement that could write", () => {
    const rw = new Database(":memory:");
    rw.exec("CREATE TABLE t (x INTEGER)");
    assert.throws(() => createContext(rw), /read-only/);
    assert.throws(
      () => assertReadonly({ fine: rw.prepare("SELECT x FROM t"), sneaky: rw.prepare("INSERT INTO t VALUES (1)") }),
      /statement sneaky is not read-only/,
    );
    rw.close();
    const stmts = Object.entries(ctx.stmts);
    assert.ok(stmts.length >= 7);
    for (const [name, stmt] of stmts) assert.equal(stmt.readonly, true, name);
  });

  it("an INSERT through the tool handle throws", () => {
    assert.equal(ctx.db.readonly, true);
    assert.throws(() => ctx.db.prepare("INSERT INTO meta (key, value) VALUES ('nb927', 'x')").run(), /readonly/i);
    assert.throws(() => ctx.db.exec("DELETE FROM samples"), /readonly/i);
  });
});

describe("no credential in reach (M5)", () => {
  it("the MCP sources import no writer, listener or credential module and never name them", () => {
    const files = fs.readdirSync(path.join(REPO, "src")).filter((f) => /^mcp.*\.ts$/.test(f));
    assert.ok(files.includes("mcp-stdio.ts") && files.includes("mcp-tools.ts"), files.join(","));
    for (const file of files) {
      const text = fs.readFileSync(path.join(REPO, "src", file), "utf8");
      const specifiers = [...text.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map((m) => m[1] as string);
      assert.ok(specifiers.length > 0, file);
      for (const spec of specifiers) {
        assert.doesNotMatch(spec, /(^|\/)(token|store|ingest|ratelimit|restart|server)(\.js|\.ts)?$/, `${file} imports ${spec}`);
      }
      for (const word of ["tokenFile", "fileTokenSource", "openDb"]) {
        assert.equal(text.includes(word), false, `${file} mentions ${word}`);
      }
    }
  });
});

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** The real entry, spawned as a client would. Resolves first; the caller asserts. */
function runServer(
  args: string[],
  lines: string[],
  entry = "src/mcp-stdio.ts",
  env: NodeJS.ProcessEnv = process.env,
): Promise<Run> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", "tsx", entry, ...args], {
      cwd: REPO,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
    child.stdout.on("data", (b: Buffer) => (stdout += b.toString("utf8")));
    child.stderr.on("data", (b: Buffer) => (stderr += b.toString("utf8")));
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(lines.length === 0 ? "" : `${lines.join("\n")}\n`);
  });
}

const rpc = (id: number, method: string, params?: object): string =>
  JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
const note = (method: string): string => JSON.stringify({ jsonrpc: "2.0", method });

function replies(run: Run): Map<number | null, Out> {
  const lines = run.stdout.split("\n").filter((l) => l !== "");
  const out = new Map<number | null, Out>();
  for (const line of lines) {
    const msg = JSON.parse(line) as Out;
    assert.equal(msg.jsonrpc, "2.0", line);
    assert.ok("result" in msg !== "error" in msg, line);
    assert.equal(out.has(msg.id), false, `one reply per id: ${line}`);
    out.set(msg.id, msg);
  }
  return out;
}

function storeState(dbPath: string): Out {
  const db = new Database(dbPath, { readonly: true });
  const state = {
    samples: db.prepare("SELECT COUNT(*) FROM samples").pluck().get(),
    deliveries: db.prepare("SELECT COUNT(*) FROM deliveries").pluck().get(),
    meta: db.prepare("SELECT COUNT(*) FROM meta").pluck().get(),
    userVersion: db.pragma("user_version", { simple: true }),
  };
  db.close();
  return { ...state, sha256: crypto.createHash("sha256").update(fs.readFileSync(dbPath)).digest("hex") };
}

describe("stdio protocol (M6) and the full-run proof (M3.4, M3.5)", () => {
  it("answers initialize, tools/list and tools/call on stdout only, and exits 0 on stdin EOF; the store is unchanged", async () => {
    const dbPath = path.join(tmp, "run.db");
    seed(dbPath).close(); // writer closed before the run
    const before = storeState(dbPath);
    const range = { start: FIRST_DAY, end: TODAY };
    const run = await runServer(
      ["--db", dbPath],
      [
        rpc(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } }),
        note("notifications/initialized"),
        rpc(2, "tools/list"),
        rpc(3, "tools/call", { name: "query_metric", arguments: { metric: STEPS, ...range } }),
        rpc(4, "tools/call", { name: "query_sleep", arguments: range }),
        rpc(5, "tools/call", { name: "list_workouts", arguments: range }),
        rpc(6, "tools/call", { name: "list_metrics", arguments: {} }),
        rpc(7, "ping"),
        rpc(8, "resources/list"),
        rpc(9, "tools/call", { name: "pipe_status", arguments: {} }),
        "{this is not json",
        note("notifications/cancelled"),
        rpc(10, "tools/call", { name: "query_metric", arguments: { metric: STEPS, start: "2026-09-19T08:00", end: TODAY } }),
      ],
    );
    assert.equal(run.code, 0, run.stderr);
    const got = replies(run);
    assert.deepEqual([...got.keys()].sort((a, b) => (a ?? -1) - (b ?? -1)), [null, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const init = got.get(1)?.result;
    assert.equal(init.protocolVersion, "2025-06-18");
    assert.deepEqual(init.capabilities, { tools: {} });
    assert.equal(init.serverInfo.name, "vitals");
    assert.deepEqual(got.get(2)?.result.tools.map((t: Out) => t.name), ["query_metric", "query_sleep", "list_workouts", "list_metrics"]);
    for (const id of [3, 4, 5, 6]) {
      const r = got.get(id)?.result;
      assert.notEqual(r.isError, true, JSON.stringify(r));
      assert.deepEqual(JSON.parse(r.content[0].text), r.structuredContent);
    }
    assert.equal(got.get(6)?.result.structuredContent.rows.length, 24);
    assert.deepEqual(got.get(7)?.result, {});
    assert.equal(got.get(8)?.error.code, -32601);
    assert.equal(got.get(9)?.error.code, -32602);
    assert.equal(got.get(null)?.error.code, -32700);
    assert.equal(got.get(10)?.result.isError, true);
    assert.match(got.get(10)?.result.content[0].text, /^start:/);
    assert.match(run.stderr, /read-only/);
    assert.deepEqual(storeState(dbPath), before, "samples, deliveries, meta, user_version and file bytes unchanged");
  });

  it("serves a WAL store while a writer holds it open (U1 a)", async () => {
    const dbPath = path.join(tmp, "wal-open.db");
    const w = seed(dbPath);
    try {
      assert.equal(w.pragma("journal_mode", { simple: true }), "wal");
      assert.ok(fs.statSync(`${dbPath}-wal`).size > 0, "frames still in the WAL");
      const total = w.prepare("SELECT COUNT(*) FROM samples").pluck().get();
      const run = await runServer(["--db", dbPath], [rpc(1, "tools/call", { name: "list_metrics", arguments: {} })]);
      assert.equal(run.code, 0, run.stderr);
      const rows = replies(run).get(1)?.result.structuredContent.rows as Out[];
      assert.equal(rows.reduce((a, r) => a + r.n, 0), total);
    } finally {
      w.close();
    }
  });

  it("serves a WAL store with every writer closed (U1 b)", async () => {
    const dbPath = path.join(tmp, "wal-closed.db");
    const w = seed(dbPath);
    const total = w.prepare("SELECT COUNT(*) FROM samples").pluck().get();
    w.close();
    // The last writer's close checkpoints and removes the WAL and shared-memory files.
    assert.equal(fs.existsSync(`${dbPath}-wal`), false);
    assert.equal(fs.existsSync(`${dbPath}-shm`), false);
    const run = await runServer(["--db", dbPath], [rpc(1, "tools/call", { name: "list_metrics", arguments: {} })]);
    assert.equal(run.code, 0, run.stderr);
    const rows = replies(run).get(1)?.result.structuredContent.rows as Out[];
    assert.equal(rows.reduce((a, r) => a + r.n, 0), total);
  });

  it("exits non-zero with a stderr line, and creates nothing, when the store is missing", async () => {
    const missing = path.join(tmp, "missing.db");
    const run = await runServer(["--db", missing], [rpc(1, "ping")]);
    assert.notEqual(run.code, 0);
    assert.equal(run.stdout, "", "nothing on stdout");
    assert.match(run.stderr, /cannot open the store read-only/);
    assert.equal(fs.existsSync(missing), false);
  });

  it("runs when a client names the entry through a symlinked path", async () => {
    const dbPath = path.join(tmp, "link.db");
    seed(dbPath, ["--groups=body"]).close();
    const link = path.join(tmp, "repo-link");
    fs.symlinkSync(REPO, link);
    const run = await runServer(["--db", dbPath], [rpc(1, "ping")], path.join(link, "src", "mcp-stdio.ts"));
    assert.equal(run.code, 0, run.stderr);
    assert.deepEqual(replies(run).get(1)?.result, {});
  });

  it("negotiates the protocol version and refuses malformed messages", () => {
    const init = (v: unknown): Out => handleLine(ctx, rpc(1, "initialize", { protocolVersion: v })) as Out;
    assert.equal(init("2025-11-25").result.protocolVersion, "2025-11-25");
    assert.equal(init("2025-03-26").result.protocolVersion, "2025-03-26");
    assert.equal(init("1999-01-01").result.protocolVersion, LATEST_PROTOCOL_VERSION);
    assert.equal(init(undefined).result.protocolVersion, LATEST_PROTOCOL_VERSION);
    assert.equal(LATEST_PROTOCOL_VERSION, "2025-11-25");
    assert.equal(handleLine(ctx, ""), null);
    assert.equal(handleLine(ctx, note("notifications/initialized")), null);
    assert.equal(handleLine(ctx, note("no/such/notification")), null);
    assert.equal((handleLine(ctx, "[1, 2]") as Out).error.code, -32600);
    assert.equal((handleLine(ctx, JSON.stringify({ jsonrpc: "2.0", id: null, method: "ping" })) as Out).error.code, -32600);
    assert.equal((handleLine(ctx, JSON.stringify({ jsonrpc: "1.0", id: 4, method: "ping" })) as Out).error.code, -32600);
    assert.equal((handleLine(ctx, rpc(5, "tools/call", {})) as Out).error.code, -32602);
  });
});

// --- NB-989: source priority, unrelated config, demo entry by real path -------

const LOW = "com.example.lowsrc";
const HIGH = "com.example.highsrc";
const PRIO_DAY = dayBack(3);

/** One day of steps from two sources; LOW has the smaller total. Returns the store path. */
function seedTwoSources(name: string): string {
  const dbPath = path.join(tmp, name);
  const db = openDb(dbPath);
  const store = createStore(db, { dbPath, tokenHeader: "x-vitals-token", truncatedAfterMinutes: 60 });
  const at = (h: number): Date => new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate() - 3, h);
  const mk = (source: string, h: number, value: number): Record<string, unknown> => ({
    kind: "quantity",
    uuid: `00000000-0000-4000-8000-${source === LOW ? "1" : "2"}${String(h).padStart(11, "0")}`,
    id: `${source}-${h}`,
    type: STEPS,
    group: "activity",
    source,
    start: at(h).toISOString(),
    end: at(h + 1).toISOString(),
    value,
    unit: "count",
  });
  const samples = [mk(LOW, 9, 1000), mk(HIGH, 9, 4000), mk(HIGH, 10, 3000)] as never[];
  const envelope = envelopeSchema.parse({
    schemaVersion: 1,
    connectivityTest: false,
    exportId: "DEM0FEED-0000-4000-8000-000000000002",
    generatedAt: NOW.toISOString(),
    batchSequence: 1,
    isFinalBatch: true,
    windowStart: new Date(NOW.getTime() - 10 * DAY_MS).toISOString(),
    windowEnd: NOW.toISOString(),
    samples,
  });
  const receivedAt = new Date(NOW.getTime() - 1000).toISOString();
  store.storeBatch(envelope, samples, receivedAt, 1000);
  db.close();
  return dbPath;
}

function dayRow(run: Run): Out {
  const r = replies(run).get(1)?.result;
  assert.notEqual(r?.isError, true, JSON.stringify(r));
  return r.structuredContent.rows[0] as Out;
}

function envWith(extra: Record<string, string>, drop: string[] = []): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  for (const k of drop) delete env[k];
  return env;
}

const stepsCall = rpc(1, "tools/call", {
  name: "query_metric",
  arguments: { metric: STEPS, bucket: "day", start: PRIO_DAY, end: PRIO_DAY },
});

describe("NB-989 source priority in the MCP server", () => {
  it("S1.1 the priority source wins in MCP and in buildFitness, and without priority the larger total wins", () => {
    const dbPath = seedTwoSources("prio.db");
    const db = openReadOnly(dbPath);
    const run = (opts: object): Out => {
      const c = createContext(db, { now: () => NOW, ...opts });
      return ok("query_metric", { metric: STEPS, bucket: "day", start: PRIO_DAY, end: PRIO_DAY }, c).rows[0] as Out;
    };
    const fitnessWinner = (priority: string[]): string | null => {
      const f = buildFitness(db, { dbPath, truncatedAfterMinutes: 60, now: NOW, sourcePriority: priority });
      return f.cards.find((c) => c.key === "steps")?.series.find((p) => p.day === PRIO_DAY)?.source ?? null;
    };
    try {
      const prio = run({ sourcePriority: ["com.example.low"] });
      assert.deepEqual(
        { mcp: prio.source, fitness: fitnessWinner(["com.example.low"]) },
        { mcp: LOW, fitness: LOW },
      );
      assert.deepEqual(prio.alternatives.map((a: Out) => a.source), [HIGH]);
      const plain = run({});
      assert.deepEqual({ mcp: plain.source, fitness: fitnessWinner([]) }, { mcp: HIGH, fitness: HIGH });
      assert.deepEqual(plain.alternatives.map((a: Out) => a.source), [LOW]);
    } finally {
      db.close();
    }
  });

  it("S1.2 the spawned server honours VITALS_SOURCE_PRIORITY, and without it the larger total wins", async () => {
    const dbPath = seedTwoSources("prio-stdio.db");
    const withPrio = await runServer(["--db", dbPath], [stepsCall], "src/mcp-stdio.ts", envWith({ VITALS_SOURCE_PRIORITY: "com.example.low" }));
    const without = await runServer(["--db", dbPath], [stepsCall], "src/mcp-stdio.ts", envWith({}, ["VITALS_SOURCE_PRIORITY", "VITALS_SOURCE_NAMES"]));
    assert.equal(withPrio.code, 0, withPrio.stderr);
    assert.equal(without.code, 0, without.stderr);
    assert.deepEqual([dayRow(withPrio).source, dayRow(without).source], [LOW, HIGH]);
  });

  it("S3 names alone change nothing in the output", async () => {
    const dbPath = seedTwoSources("names.db");
    const bare = await runServer(["--db", dbPath], [stepsCall], "src/mcp-stdio.ts", envWith({}, ["VITALS_SOURCE_PRIORITY", "VITALS_SOURCE_NAMES"]));
    const named = await runServer(
      ["--db", dbPath],
      [stepsCall],
      "src/mcp-stdio.ts",
      envWith({ VITALS_SOURCE_NAMES: "com.example.low=Low Device" }, ["VITALS_SOURCE_PRIORITY"]),
    );
    assert.equal(bare.code, 0, bare.stderr);
    assert.equal(named.code, 0, named.stderr);
    assert.deepEqual(replies(named).get(1)?.result, replies(bare).get(1)?.result);
    assert.equal(named.stdout, bare.stdout);
  });

  it("S2 an unrelated malformed setting does not stop the server", async () => {
    const dbPath = seedTwoSources("abc.db");
    const run = await runServer(["--db", dbPath], [stepsCall], "src/mcp-stdio.ts", envWith({ VITALS_READ_PORT: "abc" }));
    assert.equal(run.code, 0, run.stderr);
    const got = replies(run).get(1);
    assert.ok(got?.result !== undefined && got.error === undefined, run.stdout);
    assert.notEqual(got.result.isError, true);
  });

  it("S2 malformed source settings are ignored, never thrown", () => {
    const got = sourceSettings({ VITALS_SOURCE_PRIORITY: "=x,,junk", VITALS_SOURCE_NAMES: "=x,,junk,a=b" });
    assert.deepEqual(got, { sourcePriority: ["=x", "junk"], sourceNames: { a: "b" } });
    assert.deepEqual(sourceSettings({}), { sourcePriority: [], sourceNames: {} });
  });
});

describe("NB-989 demo entry by real path (S6)", () => {
  it("scripts/demo.ts runs when invoked through a symlinked path, and seeds a store", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vitals-demo-link-"));
    const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), "vitals-demo-tmp-"));
    try {
      const link = path.join(root, "repo-link");
      fs.symlinkSync(REPO, link);
      const run = await new Promise<Run>((resolve) => {
        const child = spawn(
          process.execPath,
          ["--import", "tsx", path.join(link, "scripts", "demo.ts"), "--no-serve"],
          {
            cwd: REPO,
            // on win32 os.tmpdir() reads TEMP/TMP, not TMPDIR
            env: { ...process.env, TMPDIR: tmpdir, TEMP: tmpdir, TMP: tmpdir },
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        let stdout = "";
        let stderr = "";
        const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
        child.stdout.on("data", (b: Buffer) => (stdout += b.toString("utf8")));
        child.stderr.on("data", (b: Buffer) => (stderr += b.toString("utf8")));
        child.on("close", (code) => {
          clearTimeout(timer);
          resolve({ code, stdout, stderr });
        });
      });
      const store = path.join(tmpdir, "vitals-demo", "demo.db");
      const exists = fs.existsSync(store);
      let rows = 0;
      if (exists) {
        const db = new Database(store, { readonly: true });
        rows = db.prepare("SELECT COUNT(*) FROM samples").pluck().get() as number;
        db.close();
      }
      const out = `code=${run.code}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`;
      assert.equal(run.code, 0, out);
      assert.equal(exists, true, `the demo store was written to the temp dir (${store})\n${out}`);
      assert.ok(rows > 0, `rows: ${rows}\n${out}`);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(tmpdir, { recursive: true, force: true });
    }
  });
});
