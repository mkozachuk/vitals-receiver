import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after } from "node:test";

/**
 * Where a test runs a service script. The rules are in the head of
 * tests/service-uninstall.test.ts: these scripts act on the label of a real
 * service, so the environment is built from nothing, HOME is a throwaway
 * folder, every program that reaches a service is a stand-in that records its
 * call, and `lak` is named by its absolute path and proven first.
 */

const BASH = "/bin/bash";
const STAND_INS = ["launchctl", "lsof", "systemctl", "loginctl", "journalctl", "systemd-analyze", "curl"];
const roots: string[] = [];

after(() => {
  for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
});

export interface Sandbox {
  root: string;
  calls: string;
  env: NodeJS.ProcessEnv;
}

export function plant(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { mode: 0o755 });
}

/**
 * `uname` says `os`. LAK_RC is the exit code of `lak`; LAK_REFUSE names the one
 * verb that `lak` fails at.
 */
export function sandbox({ repo, os: system }: { repo: string; os: "Darwin" | "Linux" }): Sandbox {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vitals-service-")));
  roots.push(root);
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  const tmp = path.join(root, "tmp");
  for (const d of [home, bin, tmp]) fs.mkdirSync(d);
  const calls = path.join(root, "calls");
  const lak = path.join(root, "kit", "lak");
  plant(lak, `#!/bin/sh\necho "lak $*" >> '${calls}'\n[ "$1" = "\${LAK_REFUSE:-}" ] && exit 1\nexit "\${LAK_RC:-0}"\n`);
  plant(path.join(bin, "uname"), `#!/bin/sh\necho ${system}\n`);
  for (const name of STAND_INS) plant(path.join(bin, name), `#!/bin/sh\necho "${name} $*" >> '${calls}'\n`);
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    USER: "tester",
    TMPDIR: tmp,
    PATH: [bin, path.dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
    LAK: lak,
  };
  const found = spawnSync(BASH, ["--noprofile", "--norc", "-c", '. "$1"; printf "%s" "$LAK_BIN"', "lak-test", path.join(repo, "scripts", "_lak.sh")], {
    env,
    encoding: "utf8",
    timeout: 10_000,
  });
  if (found.status !== 0 || found.stdout !== lak) {
    throw new Error(`_lak.sh does not find the stand-in, so nothing is run: ${found.stdout}${found.stderr}`);
  }
  return { root, calls, env };
}
