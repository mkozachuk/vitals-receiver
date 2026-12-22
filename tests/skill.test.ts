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

/** Shell builtins and one built-in cmdlet: they need no binary, so they are not declared in requires.bins. */
const BUILTINS = new Set(["cd", "set", "[", ".", "export", "printf", "echo", "umask", "Set-Content"]);

/** The lines the user runs, never the agent: exempt from requires.bins, by exact string. */
const FIREWALL_LINUX = "sudo ufw allow 4781/tcp";
const FIREWALL_WINDOWS =
  'New-NetFirewallRule -DisplayName "vitals ingest" -Direction Inbound -Protocol TCP -LocalPort 4781 -Action Allow -Profile Private';
const USER_RUN = [
  'cat "$HOME/Library/Application Support/vitals/token"',
  'cat "${XDG_CONFIG_HOME:-$HOME/.config}/vitals/token"',
  FIREWALL_LINUX,
  FIREWALL_WINDOWS,
];

/** One section per system; each is a complete path of its own. */
const SYSTEMS = ["On a Mac", "On Linux", "On Windows"] as const;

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

/** The text of one level-2 section, heading excluded. */
function section(title: string): string {
  const parts = SKILL.split(/^## (.*)$/m);
  const at = parts.findIndex((s, i) => i % 2 === 1 && s === title);
  assert.ok(at > 0, `SKILL.md has no section "${title}"`);
  return parts[at + 1] ?? "";
}

test("skill: every `npm run <x>` (and npm start/test, npm.cmd too) is a package.json script", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8")) as { scripts: Record<string, string> };
  const named = [...SKILL.matchAll(/\bnpm(?:\.cmd)? run (?:-s )?([\w:.-]+)/g)].map((m) => m[1] ?? "");
  assert.ok(named.length > 0, "SKILL.md names no npm script");
  for (const name of named) assert.ok(name in pkg.scripts, `SKILL.md runs \`npm run ${name}\`, package.json has no such script`);
  for (const m of SKILL.matchAll(/\bnpm(?:\.cmd)? (start|test)\b/g)) {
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

test("skill: ports and header match the config defaults on every system", () => {
  const demoPort = parseArgs([]).port;
  assert.equal(demoPort, 4790);
  assert.match(fs.readFileSync(path.join(REPO, "scripts", "demo.ts"), "utf8"), /\b4790\b/);

  const ports = [...SKILL.matchAll(/\b[45]7\d\d\b/g)].map((m) => Number(m[0]));
  const headers = [...SKILL.matchAll(/\bx-[a-z]+-token\b/gi)].map((m) => m[0]);
  assert.ok(headers.length > 0, "SKILL.md names no token header");
  for (const platform of ["darwin", "linux", "win32"] as const) {
    const cfg = loadConfig({}, platform);
    assert.equal(cfg.readPort, 4780);
    assert.equal(cfg.ingestPort, 4781);
    const allowed = new Set([cfg.readPort, cfg.ingestPort, demoPort, ...FALLBACK_PORTS]);
    for (const p of ports) assert.ok(allowed.has(p), `SKILL.md names port ${p}; allowed: ${[...allowed].join(", ")}`);
    for (const p of allowed) assert.ok(ports.includes(p), `SKILL.md never names port ${p}`);
    for (const h of headers) assert.equal(h, cfg.tokenHeader);
  }
});

test("skill: the token path of each system matches the config default", () => {
  // darwin and linux are joined with the host separator; SKILL.md writes them with "/". Compare in
  // "/" form so the check is the same on Windows CI and still reads the config default.
  const home = os.homedir();
  const underHome = (platform: "darwin" | "linux"): string => {
    const file = loadConfig({}, platform).tokenFile;
    assert.ok(file.startsWith(home + path.sep), `default ${platform} token file is not under the home directory`);
    return file.slice(home.length).split(path.sep).join("/");
  };
  const local = "X:\\local";
  const windows = loadConfig({ LOCALAPPDATA: local }, "win32").tokenFile;
  assert.ok(windows.startsWith(local), "default win32 token file is not under LOCALAPPDATA");

  // Every spelling SKILL.md uses, checked over the whole file and required in its own section.
  const spellings: { system: (typeof SYSTEMS)[number]; re: RegExp; tail: string }[] = [
    { system: "On a Mac", re: /(?:~|\$HOME)(\/Library\/[^`"\n]*)/g, tail: underHome("darwin") },
    { system: "On Linux", re: /~(\/\.config\/[^`"\n]*)/g, tail: underHome("linux") },
    { system: "On Linux", re: /\$\{XDG_CONFIG_HOME:-\$HOME(\/\.config\}\/[^`"\n]*)/g, tail: underHome("linux") },
    { system: "On Windows", re: /%LOCALAPPDATA%([^`"\n]*)/g, tail: windows.slice(local.length) },
  ];
  for (const { system, re, tail } of spellings) {
    assert.ok([...section(system).matchAll(re)].length > 0, `"${system}" names no token path like ${re}`);
    for (const m of SKILL.matchAll(re)) assert.equal((m[1] ?? "").replace("}", ""), tail);
  }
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

  assert.deepEqual(get(fm, "metadata", "openclaw", "os"), ["darwin", "linux", "win32"]);

  const lines = fencedLines(SKILL);
  for (const exempt of USER_RUN) assert.ok(lines.includes(exempt), `exempt line is not in SKILL.md: ${exempt}`);
  const used = new Set<string>();
  for (const line of lines) {
    if (USER_RUN.includes(line)) continue;
    // Quoted text is an argument, never a command: drop it before splitting on the shell separators.
    for (const segment of line.replace(/'[^']*'|"[^"]*"/g, "''").split(/&&|\|\||;|\|/)) {
      const first = segment.trim().split(/\s+/)[0] ?? "";
      if (first !== "" && !BUILTINS.has(first)) used.add(first.replace(/\.(?:cmd|exe)$/, ""));
    }
  }
  assert.deepEqual([...bins].sort(), [...used].sort());
});

test("skill: the receiver is pinned to one full sha, checked out once per system", () => {
  const hexRuns = new Set([...SKILL.matchAll(/[0-9a-f]{32,}/gi)].map((m) => m[0]));
  assert.equal(hexRuns.size, 1, `expected one pinned sha, found: ${[...hexRuns].join(", ")}`);
  const sha = [...hexRuns][0] ?? "";
  assert.match(sha, /^[0-9a-f]{40}$/);
  const targets = [...SKILL.matchAll(/\bgit checkout (\S+)/g)].map((m) => m[1]);
  assert.equal(targets.length, SYSTEMS.length, "SKILL.md checks out the pin outside the system sections");
  for (const system of SYSTEMS) {
    const checkouts = fencedLines(section(system)).filter((l) => l.startsWith("git checkout "));
    assert.deepEqual(checkouts, [`git checkout ${sha}`], `"${system}" must check out the pin exactly once`);
  }
});

test("skill: the Windows commands use npm.cmd, never plain npm", () => {
  const plain = /(?<![\w.])npm\s+\w/;
  for (const line of section("On Windows").split("\n")) assert.doesNotMatch(line, plain);
  // The shared sections have Windows blocks too, tagged powershell.
  const blocks = [...SKILL.matchAll(/^```powershell\n([\s\S]*?)^```$/gm)].map((m) => m[1] ?? "");
  assert.ok(blocks.length > 0, "SKILL.md has no powershell block");
  for (const block of blocks) assert.doesNotMatch(block, plain);
});

test("skill: the firewall line comes before the first start", () => {
  for (const [system, firewall] of [["On Linux", FIREWALL_LINUX], ["On Windows", FIREWALL_WINDOWS]] as const) {
    const lines = fencedLines(section(system));
    const starts = lines.flatMap((l, i) => (/\bnpm(?:\.cmd)? (?:start|run service:install)\b/.test(l) ? [i] : []));
    assert.equal(starts.length, 2, `"${system}": expected a service line and a foreground line`);
    const at = lines.indexOf(firewall);
    assert.ok(at >= 0, `"${system}" has no firewall line`);
    assert.ok(at < Math.min(...starts), `"${system}": the firewall line comes after the first start`);
  }
});
