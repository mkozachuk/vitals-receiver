import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";

/**
 * NB-1168: the Mac uninstaller stops at any argument, before `lak` is looked for.
 *
 * These scripts act on the label of a real service, so nothing here may reach a
 * real `lak`: the environment is built from nothing, HOME is a throwaway folder,
 * LAK names a stand-in by its absolute path, and each sandbox first proves that
 * scripts/_lak.sh finds that stand-in. `uname` says Darwin, so that service.sh
 * takes the Mac branch on Linux too; `launchctl` and `lsof` only record a call.
 */

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASH = "/bin/bash";
const roots: string[] = [];

after(() => {
  for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
});

const WAYS: [name: string, file: string, args: string[]][] = [
  ["service-uninstall.sh", BASH, [path.join(REPO, "scripts", "service-uninstall.sh")]],
  ["service.sh uninstall", BASH, [path.join(REPO, "scripts", "service.sh"), "uninstall"]],
  ["service.mjs uninstall", process.execPath, [path.join(REPO, "scripts", "service.mjs"), "uninstall"]],
];

const REFUSAL =
  "service-uninstall.sh takes no arguments: it removes the LaunchAgent and keeps the store, the credential and the logs. Nothing was changed.\n";

interface Sandbox {
  root: string;
  calls: string;
  env: NodeJS.ProcessEnv;
}

function plant(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { mode: 0o755 });
}

function sandbox(): Sandbox {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vitals-uninstall-")));
  roots.push(root);
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  const tmp = path.join(root, "tmp");
  for (const d of [home, bin, tmp]) fs.mkdirSync(d);
  const calls = path.join(root, "calls");
  const lak = path.join(root, "kit", "lak");
  plant(lak, `#!/bin/sh\necho "lak $*" >> '${calls}'\nexit "\${LAK_RC:-0}"\n`);
  plant(path.join(bin, "uname"), "#!/bin/sh\necho Darwin\n");
  for (const name of ["launchctl", "lsof"]) plant(path.join(bin, name), `#!/bin/sh\necho "${name} $*" >> '${calls}'\n`);
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    USER: "tester",
    TMPDIR: tmp,
    PATH: [bin, path.dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
    LAK: lak,
  };
  const found = spawnSync(BASH, ["--noprofile", "--norc", "-c", '. "$1"; printf "%s" "$LAK_BIN"', "lak-test", path.join(REPO, "scripts", "_lak.sh")], {
    env,
    encoding: "utf8",
    timeout: 10_000,
  });
  if (found.status !== 0 || found.stdout !== lak) {
    throw new Error(`_lak.sh does not find the stand-in, so nothing is uninstalled: ${found.stdout}${found.stderr}`);
  }
  return { root, calls, env };
}

/** The only way an uninstall is run here. */
function uninstall(way: (typeof WAYS)[number], args: string[], opts: { missingLak?: boolean; lakStatus?: number } = {}) {
  const s = sandbox();
  const env: NodeJS.ProcessEnv = { ...s.env };
  if (opts.missingLak) env.LAK = path.join(s.root, "no-such-lak");
  if (opts.lakStatus !== undefined) env.LAK_RC = String(opts.lakStatus);
  const [, file, base] = way;
  const r = spawnSync(file, [...base, ...args], { cwd: s.root, env, encoding: "utf8", timeout: 30_000 });
  const calls = fs.existsSync(s.calls) ? fs.readFileSync(s.calls, "utf8").split("\n").filter(Boolean) : [];
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, calls };
}

const POSIX_SHELL = process.platform === "win32" && "bash uninstall scripts: POSIX shell";

describe("mac uninstaller: an argument stops it", { skip: POSIX_SHELL }, () => {
  const ARGUMENTS = [["--purge"], ["-Purge"], ["--help"], ["foo"], [""], ["line\nbreak"], ["", "--purge"]];
  for (const way of WAYS) {
    it(`${way[0]}: exit 2, one line, lak neither looked for nor called`, () => {
      for (const args of ARGUMENTS) {
        for (const missingLak of [false, true]) {
          const what = `${JSON.stringify(args)}, ${missingLak ? "no lak" : "with lak"}`;
          assert.deepEqual(uninstall(way, args, { missingLak }), { status: 2, stdout: "", stderr: REFUSAL, calls: [] }, what);
        }
      }
    });
  }
});

describe("mac uninstaller: without an argument", { skip: POSIX_SHELL }, () => {
  const CALL = ["lak uninstall local.vitals.daemon"];
  for (const way of WAYS) {
    it(`${way[0]}: one lak call, its failure passed on, a missing lak reported`, () => {
      assert.deepEqual(uninstall(way, []), {
        status: 0,
        stdout: "uninstalled local.vitals.daemon (store, credential and logs kept)\n",
        stderr: "",
        calls: CALL,
      });
      const failed = uninstall(way, [], { lakStatus: 3 });
      assert.equal(failed.status, 3, failed.stderr);
      assert.equal(failed.stdout, "");
      assert.deepEqual(failed.calls, CALL);
      const missing = uninstall(way, [], { missingLak: true });
      assert.equal(missing.status, 1, missing.stderr);
      assert.match(missing.stderr, /^lak not found: /);
      assert.deepEqual(missing.calls, []);
    });
  }
});
