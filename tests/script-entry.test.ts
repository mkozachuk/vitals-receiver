import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, describe, it } from "node:test";

/**
 * NB-1164: a script reached through a symlink runs like one reached by its real
 * path. Everything runs a copy of the checkout with stubs for uname, systemctl
 * and the rest first on PATH, so no real service is reached.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(here, "..");
const TSX = pathToFileURL(path.join(REPO, "node_modules", "tsx", "dist", "loader.mjs")).href;
const skip = process.platform === "win32" && "symbolic links need rights on Windows, and the stubs are POSIX shell";
const roots: string[] = [];

after(() => {
  for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
});

const STUB = `#!/bin/sh
name=$(basename "$0")
printf '%s %s\\n' "$name" "$*" >> "$STUB_LOG"
case "$name" in
  uname) echo Linux ;;
  loginctl) echo yes ;;
  systemctl) [ "$2" = is-active ] && echo active ;;
esac
exit 0
`;

interface Setup {
  root: string;
  repo: string;
  linked: string;
  log: string;
  env: NodeJS.ProcessEnv;
}

/** A copy of the checkout, a link to it, and an environment that reads nothing of the owner's. */
function setup(): Setup {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vitals-entry-")));
  roots.push(root);
  const repo = path.join(root, "repo");
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  for (const d of [repo, home, bin]) fs.mkdirSync(d);
  for (const d of ["scripts", "src"]) fs.cpSync(path.join(REPO, d), path.join(repo, d), { recursive: true });
  fs.copyFileSync(path.join(REPO, "package.json"), path.join(repo, "package.json"));
  fs.symlinkSync(path.join(REPO, "node_modules"), path.join(repo, "node_modules"));
  const linked = path.join(root, "linked");
  fs.symlinkSync(repo, linked);
  for (const name of ["systemctl", "loginctl", "journalctl", "systemd-analyze", "uname"]) {
    fs.writeFileSync(path.join(bin, name), STUB, { mode: 0o755 });
  }
  const log = path.join(root, "calls.log");
  fs.writeFileSync(log, "");
  return {
    root,
    repo,
    linked,
    log,
    env: {
      HOME: home,
      USER: "tester",
      PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      XDG_STATE_HOME: path.join(home, ".local", "state"),
      LOCALAPPDATA: path.join(home, "AppData"),
      STUB_LOG: log,
      VITALS_INSTALL_WAIT: "1",
    },
  };
}

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}
function run(s: Setup, file: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<Run> {
  return new Promise((resolve) => {
    execFile(file, args, { cwd: s.root, env: { ...s.env, ...env }, encoding: "utf8", timeout: 60_000 }, (error, stdout, stderr) => {
      resolve({ code: error ? (typeof error.code === "number" ? error.code : -1) : 0, stdout, stderr });
    });
  });
}

async function deadPort(): Promise<number> {
  const s = http.createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  const port = (s.address() as AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

interface Script {
  file: string;
  args: (s: Setup) => string[];
  env: (s: Setup) => Promise<NodeJS.ProcessEnv>;
}
const none = async (): Promise<NodeJS.ProcessEnv> => ({});
const SCRIPTS: Script[] = [
  // An unknown verb: usage, and nothing is installed or removed.
  { file: "scripts/service.mjs", args: () => ["nope"], env: none },
  { file: "scripts/linux/unit.ts", args: (s) => ["paths", s.repo], env: none },
  { file: "scripts/windows/paths.ts", args: (s) => [s.repo], env: none },
  { file: "scripts/deliveries.ts", args: () => [], env: async (s) => ({ VITALS_DB: path.join(s.root, "no-store.db") }) },
  { file: "scripts/silence-check.ts", args: () => [], env: async () => ({ VITALS_URL: `http://127.0.0.1:${await deadPort()}` }) },
];

describe("scripts run through a symlink as by their real path", () => {
  for (const script of SCRIPTS) {
    it(script.file, { skip }, async () => {
      const s = setup();
      const env = await script.env(s);
      const loader = script.file.endsWith(".ts") ? ["--import", TSX] : [];
      const real = path.join(s.repo, script.file);
      // Outside the checkout, so nothing is found beside the link.
      const link = path.join(s.root, `link-${path.basename(real)}`);
      fs.symlinkSync(real, link);

      const want = await run(s, process.execPath, [...loader, real, ...script.args(s)], env);
      assert.notEqual(want.stdout + want.stderr, "", "the real path does something");
      for (const [how, file] of [["linked folder", path.join(s.linked, script.file)], ["linked file", link]] as const) {
        const got = await run(s, process.execPath, [...loader, file, ...script.args(s)], env);
        assert.deepEqual(got, want, how);
      }

      const importer = path.join(s.root, "importer.mjs");
      fs.writeFileSync(importer, `await import(${JSON.stringify(pathToFileURL(real).href)});\n`);
      const imported = await run(s, process.execPath, [...loader, importer, ...script.args(s)], env);
      assert.deepEqual(imported, { code: 0, stdout: "", stderr: "" });
    });
  }

  it("linux install and uninstall work from a linked checkout", { skip }, async () => {
    const s = setup();
    const config = s.env.XDG_CONFIG_HOME as string;
    const token = path.join(config, "vitals", "token");
    fs.mkdirSync(path.dirname(token), { recursive: true });
    fs.writeFileSync(token, "not-a-real-credential\n", { mode: 0o600 });
    const unit = path.join(config, "systemd", "user", "vitals.service");
    const db = path.join(s.env.XDG_STATE_HOME as string, "vitals", "vitals.db");
    const read = await deadPort();
    const ingest = await deadPort();
    const env = { VITALS_READ_PORT: String(read), VITALS_INGEST_PORT: String(ingest) };
    const script = (name: string): string => path.join(s.linked, "scripts", "linux", name);

    // Nothing listens, so the exit code is verify's count of failures.
    const i = await run(s, "/bin/bash", [script("service-install.sh")], env);
    assert.ok(i.code > 0, i.stdout + i.stderr);
    assert.ok(fs.existsSync(unit), i.stdout + i.stderr);
    assert.ok(fs.readFileSync(s.log, "utf8").includes("systemctl --user restart vitals.service\n"));
    assert.match(i.stdout + i.stderr, new RegExp(`\\(b\\) ingest port ${ingest}:`));

    const u = await run(s, "/bin/bash", [script("service-uninstall.sh")], env);
    assert.equal(u.code, 0, u.stdout + u.stderr);
    assert.ok(!fs.existsSync(unit), "unit removed");
    assert.ok(u.stdout.includes(`kept: ${db} and ${token} (--purge deletes them)\n`), u.stdout + u.stderr);
  });
});
