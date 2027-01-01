import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";
import { plant, sandbox, type Sandbox } from "./service-sandbox.js";

/**
 * NB-1181: the Mac installer and both Linux scripts stop at an argument they do
 * not know, before anything is looked for, called or changed.
 *
 * The rules of tests/service-uninstall.test.ts hold here too. The scripts run
 * from a throwaway copy of the checkout: the Linux ones read `<checkout>/.env`.
 * `node` is a wrapper that records its call, so a search for Node shows up.
 */

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASH = "/bin/bash";
const POSIX_SHELL = process.platform === "win32" && "bash service scripts: POSIX shell";
const roots: string[] = [];

after(() => {
  for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
});

function checkoutCopy(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vitals-args-")));
  roots.push(root);
  const dir = path.join(root, "repo");
  fs.mkdirSync(dir);
  fs.cpSync(path.join(REPO, "scripts"), path.join(dir, "scripts"), { recursive: true });
  fs.cpSync(path.join(REPO, "src"), path.join(dir, "src"), { recursive: true });
  fs.copyFileSync(path.join(REPO, "package.json"), path.join(dir, "package.json"));
  fs.symlinkSync(path.join(REPO, "node_modules"), path.join(dir, "node_modules"));
  return dir;
}
// Not on Windows: every test that runs these scripts is skipped there.
const CHECKOUT = process.platform === "win32" ? REPO : checkoutCopy();

type Way = [name: string, file: string, args: string[]];

function ways(name: string, script: string, verb: string): Way[] {
  const scripts = path.join(CHECKOUT, "scripts");
  return [
    [name, BASH, [path.join(scripts, script)]],
    [`service.sh ${verb}`, BASH, [path.join(scripts, "service.sh"), verb]],
    [`service.mjs ${verb}`, process.execPath, [path.join(scripts, "service.mjs"), verb]],
  ];
}

const MAC_TOKEN = ["Library", "Application Support", "vitals", "token"];
const MAC_DB = ["Library", "Application Support", "vitals", "vitals.db"];
const LINUX_TOKEN = [".config", "vitals", "token"];
const LINUX_DB = [".local", "state", "vitals", "vitals.db"];
const UNIT = [".config", "systemd", "user", "vitals.service"];

interface Box extends Sandbox {
  home: string;
  node: string;
}

/** A sandbox with an installed service in its HOME, in the places of both systems. */
function box(system: "Darwin" | "Linux"): Box {
  const s = sandbox({ repo: CHECKOUT, os: system });
  const home = s.env.HOME!;
  const node = path.join(s.root, "bin", "node");
  plant(node, `#!/bin/sh\necho "node $*" | head -n 1 >> '${s.calls}'\nexec '${process.execPath}' "$@"\n`);
  for (const file of [MAC_TOKEN, MAC_DB, [...MAC_DB.slice(0, -1), "vitals.db-wal"], LINUX_TOKEN, LINUX_DB, [...LINUX_DB.slice(0, -1), "vitals.db-wal"], UNIT]) {
    const full = path.join(home, ...file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, `planted ${file.at(-1)}\n`, { mode: 0o640 });
  }
  // Nothing listens on these; the live daemon's defaults stay out of reach.
  const env: NodeJS.ProcessEnv = { ...s.env, VITALS_READ_PORT: "1", VITALS_INGEST_PORT: "2", VITALS_INSTALL_WAIT: "1" };
  if (system === "Darwin") env.VITALS_NODE = node;
  return { ...s, env, home, node };
}

/** Names, modes and contents of everything below `dir`. */
function snapshot(dir: string): string[] {
  return fs
    .readdirSync(dir, { recursive: true, encoding: "utf8" })
    .sort()
    .map((name) => {
      const full = path.join(dir, name);
      const stat = fs.lstatSync(full);
      return `${name} ${stat.mode.toString(8)} ${stat.isFile() ? fs.readFileSync(full, "utf8") : ""}`;
    });
}

function run(b: Box, way: Way, args: string[], env: NodeJS.ProcessEnv = {}) {
  fs.rmSync(b.calls, { force: true });
  const [, file, base] = way;
  const r = spawnSync(file, [...base, ...args], { cwd: b.root, env: { ...b.env, ...env }, encoding: "utf8", timeout: 30_000 });
  const calls = fs.existsSync(b.calls) ? fs.readFileSync(b.calls, "utf8").split("\n").filter(Boolean) : [];
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, calls };
}

const ALL = [["foo"], ["--help"], [""], ["line\nbreak"], ["a b"], ["", ""]];

const SCRIPTS: { name: string; system: "Darwin" | "Linux"; ways: Way[]; wrong: string[][]; refusal: string }[] = [
  {
    name: "mac installer",
    system: "Darwin",
    ways: ways("service-install.sh", "service-install.sh", "install"),
    wrong: [...ALL, ["--purge"], ["--print-node", "x"], ["--print-node", ""], ["", "--print-node"], ["--print-node", "--print-node"], ["--print-node=1"]],
    refusal: "service-install.sh takes no arguments, or --print-node alone to report which Node it would use. Nothing was changed.\n",
  },
  {
    name: "linux installer",
    system: "Linux",
    ways: ways("linux/service-install.sh", path.join("linux", "service-install.sh"), "install"),
    wrong: [...ALL, ["--print-node"], ["--purge"], ["", "x"]],
    refusal: "service-install.sh takes no arguments: it installs the systemd user unit and starts it. Nothing was changed.\n",
  },
  {
    name: "linux uninstaller",
    system: "Linux",
    ways: ways("linux/service-uninstall.sh", path.join("linux", "service-uninstall.sh"), "uninstall"),
    wrong: [...ALL, ["", "--purge"], ["--purge", "extra"], ["--purge", ""], ["extra", "--purge"], ["--purge", "--purge"], ["-Purge"], ["--purge=1"]],
    refusal: "service-uninstall.sh takes no arguments, or --purge alone to delete the store and the credential too. Nothing was changed.\n",
  },
];

for (const script of SCRIPTS) {
  describe(`${script.name}: an argument it does not know stops it`, { skip: POSIX_SHELL }, () => {
    for (const way of script.ways) {
      it(`${way[0]}: exit 2, one line, nothing called or changed`, () => {
        const b = box(script.system);
        const before = snapshot(b.home);
        for (const args of script.wrong) {
          const what = JSON.stringify(args);
          assert.deepEqual(run(b, way, args), { status: 2, stdout: "", stderr: script.refusal, calls: [] }, what);
          assert.deepEqual(snapshot(b.home), before, what);
        }
      });
    }
  });
}

const notNode = (calls: string[]): string[] => calls.filter((c) => !c.startsWith("node "));

describe("mac installer: what it knows still works", { skip: POSIX_SHELL }, () => {
  for (const way of SCRIPTS[0]!.ways) {
    it(`${way[0]}: nothing goes on to lak, --print-node only reports`, () => {
      const b = box("Darwin");
      const installed = run(b, way, [], { LAK_REFUSE: "lint" });
      assert.equal(installed.status, 1, installed.stderr);
      assert.match(installed.stderr, /lak lint failed on the rendered plist/);
      // Nothing after the lint: nothing was uninstalled or killed.
      assert.deepEqual(notNode(installed.calls).map((c) => c.split(" ").slice(0, 2).join(" ")), ["lak render", "lak lint"]);

      const printed = run(b, way, ["--print-node"]);
      assert.equal(printed.status, 0, printed.stderr);
      assert.equal(printed.stdout, `using node ${process.version} at ${b.node}\n${b.node}\n`);
      assert.deepEqual(notNode(printed.calls), []);
    });
  }
});

describe("linux uninstaller: what it knows still works", { skip: POSIX_SHELL }, () => {
  for (const way of SCRIPTS[2]!.ways) {
    it(`${way[0]}: nothing keeps the data, --purge deletes it`, () => {
      const b = box("Linux");
      const data = [LINUX_DB, LINUX_TOKEN].map((f) => path.join(b.home, ...f));
      const kept = run(b, way, []);
      assert.equal(kept.status, 0, kept.stderr);
      assert.equal(fs.existsSync(path.join(b.home, ...UNIT)), false);
      assert.deepEqual(data.map((f) => fs.existsSync(f)), [true, true]);
      const purged = run(b, way, ["--purge"]);
      assert.equal(purged.status, 0, purged.stderr);
      assert.deepEqual(data.map((f) => fs.existsSync(f)), [false, false]);
    });
  }
});
