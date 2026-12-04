import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { buildDashboard, localDay, type DashboardOptions } from "../src/dashboard.js";
import { openDb, type Db } from "../src/db.js";
import { buildFitness } from "../src/fitness.js";
import { callTool, createContext, openReadOnly } from "../src/mcp-tools.js";
import { renderDashboard } from "../src/render.js";
import { harness, pinnedClock } from "./helpers.js";

/**
 * NB-992: the /pipe step sparkline resolves each day with the same source
 * priority as the fitness face and the MCP tools. Synthetic store only.
 */

const NOW = new Date(2026, 8, 19, 12, 0, 0);
const DAY = localDay(NOW);
const STEPS = "HKQuantityTypeIdentifierStepCount";
const WATCH = "com.example.watch";
const PHONE = "com.example.phone";
const PRIORITY = [WATCH];
const NAMES = { [WATCH]: "Watch", [PHONE]: "Phone" };

let tmp: string;
let dbPath: string;
let writer: Db;
let base: DashboardOptions;

function insert(db: Db, uuid: string, source: string, hour: number, value: number): void {
  const at = new Date(2026, 8, 19, hour, 0, 0).toISOString();
  const end = new Date(2026, 8, 19, hour, 30, 0).toISOString();
  db.prepare(
    `INSERT INTO samples (uuid, content_id, type, sample_group, kind, source, start_at, end_at, value, unit, raw, export_id, received_at)
     VALUES (@uuid, @uuid, @type, 'g', 'quantity', @source, @at, @end, @value, 'count', '{}', 'e1', @at)`,
  ).run({ uuid, type: STEPS, source, at, end, value });
}

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vitals-nb992-"));
  dbPath = path.join(tmp, "main.db");
  writer = openDb(dbPath);
  insert(writer, "w1", WATCH, 8, 3000);
  insert(writer, "p1", PHONE, 9, 9000);
  base = { dbPath, truncatedAfterMinutes: 90, now: NOW };
});

after(() => {
  writer.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("NB-992 /pipe step source priority", () => {
  it("A: dashboard, fitness and MCP agree on the priority source's day", () => {
    const opts = { ...base, sourcePriority: PRIORITY, sourceNames: NAMES };
    const dash = buildDashboard(writer, opts).steps.find((s) => s.day === DAY);
    const fit = buildFitness(writer, opts)
      .cards.find((c) => c.key === "steps")
      ?.series.find((s) => s.day === DAY);

    const ro = openReadOnly(dbPath);
    try {
      const ctx = createContext(ro, { now: () => NOW, sourcePriority: PRIORITY, sourceNames: NAMES });
      const res = callTool(ctx, "query_metric", { metric: STEPS, start: DAY, end: DAY, bucket: "day" });
      const rows = (res?.structuredContent as { rows: { day: string; source: string; sum: number }[] }).rows;
      const mcp = rows.find((r) => r.day === DAY);

      const expected = { source: WATCH, value: 3000 };
      assert.deepEqual(
        [
          { source: dash?.source, value: dash?.value },
          { source: fit?.source, value: fit?.value },
          { source: mcp?.source, value: mcp?.sum },
        ],
        [expected, expected, expected],
      );
    } finally {
      ro.close();
    }
  });

  it("B: without priority the higher-total source wins", () => {
    const day = buildDashboard(writer, base).steps.find((s) => s.day === DAY);
    assert.deepEqual({ source: day?.source, value: day?.value }, { source: PHONE, value: 9000 });
  });

  it("C: empty priority/names change neither the model nor the HTML", () => {
    const plain = buildDashboard(writer, base);
    const empty = buildDashboard(writer, { ...base, sourcePriority: [], sourceNames: {} });
    assert.deepEqual(plain, empty);
    assert.equal(renderDashboard(plain), renderDashboard(empty));
  });

  it("D: the read server feeds VITALS_SOURCE_PRIORITY into the /pipe model", async () => {
    const h = harness({ VITALS_SOURCE_PRIORITY: WATCH }, { now: pinnedClock(NOW) });
    try {
      insert(h.db, "w1", WATCH, 8, 3000);
      insert(h.db, "p1", PHONE, 9, 9000);
      const res = await h.read.inject({ method: "GET", url: "/api/summary" });
      assert.equal(res.statusCode, 200);
      const day = (res.json() as { steps: { day: string; source: string; value: number }[] }).steps.find(
        (s) => s.day === DAY,
      );
      assert.deepEqual({ source: day?.source, value: day?.value }, { source: WATCH, value: 3000 });
    } finally {
      await h.close();
    }
  });
});
