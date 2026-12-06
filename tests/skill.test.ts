import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { loadConfig } from "../src/config.js";
import { parseArgs } from "../scripts/demo.js";

/**
 * Drift test for the agent skill in skills/healthd-dashboard. The skill is a
 * copy of how to run this repo, written for an agent; these checks fail when
 * the repo changes under it (a script renamed, a default port moved, a new
 * command the frontmatter does not declare).
 */

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FOLDER = "healthd-dashboard";
const SKILL_PATH = path.join(REPO, "skills", FOLDER, "SKILL.md");
const SKILL = fs.readFileSync(SKILL_PATH, "utf8");

/** Shell builtins: they need no binary, so they are not declared in requires.bins. */
const BUILTINS = new Set(["cd", "set", "[", ".", "export", "printf", "echo"]);

/** The one command the user runs, never the agent (step 8): exempt from requires.bins. */
const USER_RUN_CAT = 'cat "$HOME/Library/Application Support/vitals/token"';

/** The fallback pair the port preflight writes to .env when the defaults are taken. */
const FALLBACK_PORTS = [5780, 5781];

type Yaml = string | string[] | { [key: string]: Yaml };

/** The subset of YAML the frontmatter uses: nested maps by indentation, plain or
 *  double-quoted scalars, and flow lists. Anything else throws. */
function parseFrontmatter(text: string): { [key: string]: Yaml } {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (m === null) throw new Error("SKILL.md: no frontmatter");
  const root: { [key: string]: Yaml } = {};
  const stack: { indent: number; map: { [key: string]: Yaml } }[] = [{ indent: -1, map: root }];
  for (const line of (m[1] ?? "").split("\n")) {
    if (line.trim() === "") continue;
    const kv = /^( *)([A-Za-z][\w-]*):(?: (.*))?$/.exec(line);
    if (kv === null) throw new Error(`frontmatter: cannot parse ${JSON.stringify(line)}`);
    const indent = (kv[1] ?? "").length;
    while ((stack.at(-1)?.indent ?? -1) >= indent) stack.pop();
    const parent = stack.at(-1);
    if (parent === undefined) throw new Error(`frontmatter: bad indent ${JSON.stringify(line)}`);
    const key = kv[2] ?? "";
    const raw = (kv[3] ?? "").trim();
    if (raw === "") {
      const child: { [key: string]: Yaml } = {};
      parent.map[key] = child;
      stack.push({ indent, map: child });
    } else if (raw.startsWith("[")) {
      if (!raw.endsWith("]")) throw new Error(`frontmatter: unclosed list ${JSON.stringify(line)}`);
      parent.map[key] = raw
        .slice(1, -1)
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
    } else if (raw.startsWith('"')) {
      parent.map[key] = JSON.parse(raw) as string;
    } else {
      if (/: |\s#/.test(raw)) throw new Error(`frontmatter: plain scalar needs quotes ${JSON.stringify(line)}`);
      parent.map[key] = raw;
    }
  }
  return root;
}

function get(node: Yaml | undefined, ...keys: string[]): Yaml | undefined {
  let cur = node;
  for (const k of keys) {
    if (cur === undefined || typeof cur === "string" || Array.isArray(cur)) return undefined;
    cur = cur[k];
  }
  return cur;
}

/** Every line inside a fenced code block. */
function fencedLines(text: string): string[] {
  const out: string[] = [];
  let inside = false;
  for (const line of text.split("\n")) {
    if (line.trim().startsWith("```")) {
      inside = !inside;
      continue;
    }
    if (inside && line.trim() !== "") out.push(line.trim());
  }
  assert.equal(inside, false, "SKILL.md: unclosed code fence");
  return out;
}

test("skill: every `npm run <x>` (and npm start/test) is a package.json script", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8")) as { scripts: Record<string, string> };
  const named = [...SKILL.matchAll(/\bnpm run (?:-s )?([\w:.-]+)/g)].map((m) => m[1] ?? "");
  assert.ok(named.length > 0, "SKILL.md names no npm script");
  for (const name of named) assert.ok(name in pkg.scripts, `SKILL.md runs \`npm run ${name}\`, package.json has no such script`);
  for (const m of SKILL.matchAll(/\bnpm (start|test)\b/g)) {
    assert.ok((m[1] ?? "") in pkg.scripts, `SKILL.md runs \`npm ${m[1]}\`, package.json has no such script`);
  }
});

test("skill: every VITALS_* name it uses is read by src/config.ts", () => {
  const config = fs.readFileSync(path.join(REPO, "src", "config.ts"), "utf8");
  // No leading \b: in the printf line the name follows a literal "\n" (a word character).
  const names = new Set([...SKILL.matchAll(/(?<![A-Z_])VITALS_[A-Z_]+/g)].map((m) => m[0]));
  assert.ok(names.size > 0);
  assert.ok(names.has("VITALS_READ_PORT") && names.has("VITALS_INGEST_PORT"), "the port preflight names are not found");
  for (const name of names) assert.ok(new RegExp(`\\b${name}\\b`).test(config), `${name} is not in src/config.ts`);
});

test("skill: ports, header and token path match the macOS config defaults", () => {
  const cfg = loadConfig({}, "darwin");
  const demoPort = parseArgs([]).port;
  assert.equal(demoPort, 4790);
  assert.match(fs.readFileSync(path.join(REPO, "scripts", "demo.ts"), "utf8"), /\b4790\b/);

  const ports = [...SKILL.matchAll(/\b[45]7\d\d\b/g)].map((m) => Number(m[0]));
  const allowed = new Set([cfg.readPort, cfg.ingestPort, demoPort, ...FALLBACK_PORTS]);
  for (const p of ports) assert.ok(allowed.has(p), `SKILL.md names port ${p}; allowed: ${[...allowed].join(", ")}`);
  for (const p of allowed) assert.ok(ports.includes(p), `SKILL.md never names port ${p}`);
  assert.equal(cfg.readPort, 4780);
  assert.equal(cfg.ingestPort, 4781);

  const headers = [...SKILL.matchAll(/\bx-[a-z]+-token\b/gi)].map((m) => m[0]);
  assert.ok(headers.length > 0, "SKILL.md names no token header");
  for (const h of headers) assert.equal(h, cfg.tokenHeader);

  const home = os.homedir();
  assert.ok(cfg.tokenFile.startsWith(home + path.sep), "default token file is not under the home directory");
  // The config joins with the host separator; SKILL.md is macOS text with "/". Compare in "/" form so
  // the check is the same on Windows CI (tail "\Library\...") and still reads the config default.
  const tail = cfg.tokenFile.slice(home.length).split(path.sep).join("/");
  const paths = [...SKILL.matchAll(/(?:~|\$HOME)(\/Library\/[^`"\n]*)/g)].map((m) => m[1]);
  assert.ok(paths.length > 0, "SKILL.md names no token path");
  for (const p of paths) assert.equal(p, tail);
});

test("skill: frontmatter name, description and requires.bins match the commands", () => {
  const fm = parseFrontmatter(SKILL);
  assert.equal(fm.name, FOLDER);
  assert.equal(path.basename(path.dirname(SKILL_PATH)), FOLDER);
  const description = fm.description;
  assert.ok(typeof description === "string" && description.length > 0, "description missing");
  assert.ok(description.length <= 200, `description is ${description.length} chars, max 200`);

  const bins = get(fm, "metadata", "openclaw", "requires", "bins");
  assert.ok(Array.isArray(bins), "metadata.openclaw.requires.bins is not a list");
  assert.equal(new Set(bins).size, bins.length, "requires.bins has duplicates");

  const used = new Set<string>();
  for (const line of fencedLines(SKILL)) {
    if (line === USER_RUN_CAT) continue;
    for (const segment of line.split(/&&|\|\||;|\|/)) {
      const first = segment.trim().split(/\s+/)[0] ?? "";
      if (first !== "" && !BUILTINS.has(first)) used.add(first);
    }
  }
  assert.deepEqual([...bins].sort(), [...used].sort());
});

test("skill: the receiver is pinned to one full sha, the only git checkout target", () => {
  const hexRuns = new Set([...SKILL.matchAll(/[0-9a-f]{32,}/gi)].map((m) => m[0]));
  assert.equal(hexRuns.size, 1, `expected one pinned sha, found: ${[...hexRuns].join(", ")}`);
  const sha = [...hexRuns][0] ?? "";
  assert.match(sha, /^[0-9a-f]{40}$/);
  const targets = [...SKILL.matchAll(/\bgit checkout (\S+)/g)].map((m) => m[1]);
  assert.ok(targets.length > 0, "SKILL.md has no git checkout");
  for (const t of targets) assert.equal(t, sha);
});
