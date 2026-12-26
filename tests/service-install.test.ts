import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";

/**
 * NB-1159: the installers open a database to check the module, and the commands
 * they print repair it. The printed lines are run exactly as printed.
 *
 * Stood in for: better-sqlite3 (imports fine, throws when a database is opened
 * by a Node other than the one that "installed" it), npm (only `ci` and
 * `run service:install`, never the real one), on Mac and Linux the Nodes (sh
 * wrappers around the real one, each with its own identity, and an old one),
 * and systemctl/loginctl (they only leave a marker). On Windows the second Node
 * is a copy of node.exe. The scripts run from a throwaway copy of the checkout.
 *
 * NB-1168: the printed lines stay valid UTF-8 for folder names with letters that
 * the bash 3.2 of macOS cuts, so there stderr is read as bytes.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(here, "..");
const WINDOWS = process.platform === "win32";
const POSIX_ONLY = { skip: WINDOWS && "needs a POSIX shell" };
const roots: string[] = [];

after(() => {
  for (const r of roots) {
    try {
      fs.rmSync(r, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Windows may still hold the copied node.exe; a leftover is not a failure.
    }
  }
});

const IDENTITY = `process.env.STAND_IN_NODE || fs.realpathSync.native(process.execPath).toLowerCase()`;

const STAND_IN: Record<string, string> = {
  "package.json": `{ "name": "better-sqlite3", "type": "module", "main": "index.js" }\n`,
  "index.js": `import fs from "node:fs";
export default class Database {
  constructor() {
    const me = ${IDENTITY};
    if (fs.readFileSync(new URL("./installed-by", import.meta.url), "utf8") !== me) {
      throw new Error("built for another Node");
    }
  }
  close() {}
}
`,
};

/** What `npm ci` does here: "installs" for the Node that runs this file. */
const NPM_CI = `import fs from "node:fs";
const dir = "node_modules/better-sqlite3";
fs.mkdirSync(dir, { recursive: true });
for (const [name, text] of Object.entries(${JSON.stringify(STAND_IN)})) fs.writeFileSync(dir + "/" + name, text);
fs.writeFileSync(dir + "/installed-by", ${IDENTITY});
// The Windows test needs tsx to stay missing: it stops the install before any task.
if (process.platform !== "win32") {
  fs.mkdirSync("node_modules/tsx/dist", { recursive: true });
  if (!fs.existsSync("node_modules/tsx/dist/loader.mjs")) fs.writeFileSync("node_modules/tsx/dist/loader.mjs", "");
}
`;

interface Result {
  code: number;
  stdout: string;
  stderr: string;
}

function run(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<Result> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { cwd, env, encoding: "utf8", timeout: 120_000 }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") reject(error);
      else resolve({ code: error ? Number(error.code) : 0, stdout, stderr });
    });
  });
}

/** The lines a user is meant to paste: the only indented ones. */
function commands(stderr: string): string[] {
  return stderr.split(/\r?\n/).filter((l) => /^\s{2,}\S/.test(l));
}

function write(file: string, text: string, mode = 0o644): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { mode });
}

function tempRoot(): string {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "vitals-install-")));
  roots.push(root);
  return root;
}

function copyCheckout(checkout: string): void {
  for (const name of ["scripts", "src", "package.json"]) {
    fs.cpSync(path.join(REPO, name), path.join(checkout, name), { recursive: true });
  }
}

function standIn(checkout: string): void {
  for (const [name, text] of Object.entries(STAND_IN)) write(path.join(checkout, "node_modules", "better-sqlite3", name), text);
}

function installedBy(checkout: string, identity: string): void {
  write(path.join(checkout, "node_modules", "better-sqlite3", "installed-by"), identity);
}

function shQuote(s: string): string {
  return `'${s.replaceAll("'", `'\\''`)}'`;
}

interface Box {
  checkout: string;
  home: string;
  marker: string;
  chosen: string;
  other: string;
  old: string;
  env: NodeJS.ProcessEnv;
  /** PATH with the given Node's folder first. */
  pathWith: (node: string) => string;
}

/** `letters`, if given, is part of the checkout's folder and of both Nodes' folders. */
function box(tsx: "empty" | "real" | "none", letters = ""): Box {
  const root = tempRoot();
  const suffix = letters && ` ${letters}`;
  const checkout = path.join(root, `check out $x (1)${suffix}`);
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  const marker = path.join(root, "service-manager-called");
  for (const d of [home, bin, path.join(root, "tmp")]) fs.mkdirSync(d, { recursive: true });
  copyCheckout(checkout);

  if (tsx !== "none") {
    standIn(checkout);
    const dir = path.join(checkout, "node_modules", "tsx");
    if (tsx === "real") fs.symlinkSync(path.join(REPO, "node_modules", "tsx"), dir);
    else write(path.join(dir, "dist", "loader.mjs"), "");
  }

  const wrapper = (folder: string, name: string): string => {
    const node = path.join(root, folder, "node");
    write(node, `#!/bin/sh\nSTAND_IN_NODE=${name}\nexport STAND_IN_NODE\nexec ${shQuote(process.execPath)} "$@"\n`, 0o755);
    return node;
  };
  // A space in the chosen folder, so the PATH part of the printed line needs its quoting.
  const chosen = wrapper(path.join(`with space${suffix}`, "chosen"), "chosen");
  const other = wrapper(`other${suffix}`, "other");
  const old = path.join(root, "old", "node");
  // Fails only the version probe: the module would load, so the limit alone rules it out.
  write(old, `#!/bin/sh\n[ "$1" = --version ] && { echo v20.11.1; exit 0; }\ncase "$2" in *process.versions*) exit 1 ;; esac\nexit 0\n`, 0o755);

  const stub = path.join(root, "npm-ci.mjs");
  write(stub, NPM_CI);
  write(
    path.join(bin, "npm"),
    `#!/bin/sh
[ "$*" = ci ] && exec node ${shQuote(stub)}
[ "$*" = "run service:install" ] && exec /bin/bash scripts/service-install.sh --print-node
exit 9
`,
    0o755,
  );
  for (const name of ["systemctl", "loginctl"]) {
    write(path.join(bin, name), `#!/bin/sh\n: > ${shQuote(marker)}\n`, 0o755);
  }

  const pathWith = (node: string): string => [path.dirname(node), bin, "/usr/bin", "/bin"].join(":");
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    USER: "tester",
    PATH: pathWith(other),
    TMPDIR: path.join(root, "tmp"),
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_STATE_HOME: path.join(home, ".local", "state"),
    VITALS_NODE: chosen,
  };
  return { checkout, home, marker, chosen, other, old, env, pathWith };
}

function macInstall(b: Box, cwd = "/", env: NodeJS.ProcessEnv = {}): Promise<Result> {
  return run("/bin/bash", [path.join(b.checkout, "scripts", "service-install.sh"), "--print-node"], cwd, { ...b.env, ...env });
}

/** Run a printed line as the user would paste it: from some other folder. */
function paste(shell: string, line: string, env: NodeJS.ProcessEnv): Promise<Result> {
  const args = shell.endsWith("zsh") ? ["-f", "-c", line] : ["-c", line];
  return run(shell, args, "/", env);
}

const SHELLS = ["/bin/bash", "/bin/zsh"].filter((s) => fs.existsSync(s));

const LETTERS = "Проєкт ї ł it's";
const LOCALES: NodeJS.ProcessEnv[] = [{ LC_ALL: "en_US.UTF-8" }, { LANG: "en_US.UTF-8" }];

/** The printed lines of a failed install, read as bytes: a cut letter fails here. */
function printed(script: string, args: string[], env: NodeJS.ProcessEnv): Promise<string[]> {
  return new Promise((resolve, reject) => {
    execFile("/bin/bash", [script, ...args], { cwd: "/", env, encoding: "buffer", timeout: 120_000 }, (error, _stdout, stderr) => {
      try {
        assert.equal(error?.code, 1, stderr.toString());
        let text: string;
        try {
          text = new TextDecoder("utf-8", { fatal: true }).decode(stderr);
        } catch {
          assert.fail(`stderr is not valid UTF-8, a letter was cut: ${stderr.toString()}`);
        }
        resolve(commands(text));
      } catch (e) {
        reject(e);
      }
    });
  });
}

function macPrinted(b: Box, env = b.env): Promise<string[]> {
  return printed(path.join(b.checkout, "scripts", "service-install.sh"), ["--print-node"], env);
}

function linuxPrinted(b: Box, env = b.env): Promise<string[]> {
  return printed(path.join(b.checkout, "scripts", "linux", "service-install.sh"), [], env);
}

function assertRefused(b: Box, r: Result): void {
  assert.equal(r.code, 1, r.stderr);
  assert.ok(r.stderr.includes(`does not load under Node ${process.version} at ${b.chosen}.`), r.stderr);
  assert.ok(!r.stderr.includes("npm rebuild"), r.stderr);
}

describe("mac installer: the database module", POSIX_ONLY, () => {
  it("passes a good install from any folder, output unchanged", async () => {
    const b = box("empty");
    installedBy(b.checkout, "chosen");
    const r = await macInstall(b);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stderr, "");
    assert.equal(r.stdout, `using node ${process.version} at ${b.chosen}\n${b.chosen}\n`);
  });

  it("refuses a module installed by another Node, and its npm ci line repairs it", async () => {
    const b = box("empty");
    for (const shell of SHELLS) {
      installedBy(b.checkout, "other");
      const r = await macInstall(b);
      assertRefused(b, r);
      const lines = commands(r.stderr);
      assert.equal(lines.length, 2, r.stderr);
      assert.match(lines[0] ?? "", /npm ci$/);
      const fix = await paste(shell, lines[0] ?? "", b.env);
      assert.equal(fix.code, 0, `${shell}: ${fix.stderr}`);
      const again = await macInstall(b);
      assert.equal(again.code, 0, `${shell}: ${again.stderr}`);
    }
  });

  it("offers the Node on PATH where the module loads, and that line passes the check", async () => {
    const b = box("empty");
    installedBy(b.checkout, "other");
    const lines = commands((await macInstall(b)).stderr);
    assert.match(lines[1] ?? "", /VITALS_NODE=.* npm run service:install$/);
    for (const shell of SHELLS) {
      const r = await paste(shell, lines[1] ?? "", b.env);
      assert.equal(r.code, 0, `${shell}: ${r.stderr}`);
      assert.ok(r.stdout.endsWith(`\n${b.other}\n`), r.stdout);
    }
  });

  it("offers no other Node when it would not work", async () => {
    const b = box("empty");
    const cases: [string, string, string][] = [
      ["the chosen one", b.chosen, "other"],
      ["an old one", b.old, "other"],
      ["one that does not load it either", b.other, "third"],
    ];
    for (const [name, onPath, builtBy] of cases) {
      installedBy(b.checkout, builtBy);
      const r = await macInstall(b, "/", { PATH: b.pathWith(onPath) });
      assertRefused(b, r);
      const lines = commands(r.stderr);
      assert.equal(lines.length, 1, `${name}: ${r.stderr}`);
      assert.match(lines[0] ?? "", /npm ci$/, name);
    }
  });

  it("says npm ci when dependencies are missing, and that line repairs it", async () => {
    for (const shell of SHELLS) {
      const b = box("none");
      const r = await macInstall(b);
      assert.equal(r.code, 1, r.stderr);
      assert.match(r.stderr, /dependencies missing/);
      assert.ok(!r.stderr.includes("npm install"), r.stderr);
      const lines = commands(r.stderr);
      assert.equal(lines.length, 1, r.stderr);
      assert.match(lines[0] ?? "", /npm ci$/);
      const fix = await paste(shell, lines[0] ?? "", b.env);
      assert.equal(fix.code, 0, `${shell}: ${fix.stderr}`);
      const again = await macInstall(b);
      assert.equal(again.code, 0, `${shell}: ${again.stderr}`);
    }
  });

  it("prints absolute paths for a relative VITALS_NODE", async () => {
    const b = box("empty");
    installedBy(b.checkout, "other");
    const parent = path.dirname(path.dirname(b.chosen));
    const relative = { VITALS_NODE: path.relative(parent, b.chosen) };
    const r = await macInstall(b, parent, relative);
    assertRefused(b, r);
    assert.equal(r.stderr, (await macInstall(b)).stderr);
    const fix = await paste("/bin/bash", commands(r.stderr)[0] ?? "", b.env);
    assert.equal(fix.code, 0, fix.stderr);
    const again = await macInstall(b, parent, relative);
    assert.equal(again.code, 0, again.stderr);
  });
});

describe("mac installer: folder names beyond ASCII", POSIX_ONLY, () => {
  it("prints a whole npm ci line when dependencies are missing, and it repairs", async () => {
    for (const locale of LOCALES) {
      for (const shell of SHELLS) {
        const b = box("none", LETTERS);
        const env = { ...b.env, ...locale };
        const lines = await macPrinted(b, env);
        assert.equal(lines.length, 1, lines.join("\n"));
        const fix = await paste(shell, lines[0] ?? "", env);
        assert.equal(fix.code, 0, `${shell}: ${fix.stderr}`);
        const again = await macInstall(b, "/", locale);
        assert.equal(again.code, 0, `${shell}: ${again.stderr}`);
      }
    }
  });

  it("prints whole lines when the module does not load: npm ci repairs, the other Node passes", async () => {
    for (const locale of LOCALES) {
      for (const shell of SHELLS) {
        const b = box("empty", LETTERS);
        const env = { ...b.env, ...locale };
        installedBy(b.checkout, "other");
        const lines = await macPrinted(b, env);
        assert.equal(lines.length, 2, lines.join("\n"));
        const select = await paste(shell, lines[1] ?? "", env);
        assert.equal(select.code, 0, `${shell}: ${select.stderr}`);
        assert.ok(select.stdout.endsWith(`\n${b.other}\n`), select.stdout);
        const fix = await paste(shell, lines[0] ?? "", env);
        assert.equal(fix.code, 0, `${shell}: ${fix.stderr}`);
        const again = await macInstall(b, "/", locale);
        assert.equal(again.code, 0, `${shell}: ${again.stderr}`);
      }
    }
  });
});

describe("installers: the printed lines for ASCII folder names", POSIX_ONLY, () => {
  /** What %q makes of a printable ASCII path: a backslash before each special character. */
  const escaped = (s: string): string => s.replace(/[^A-Za-z0-9_/.+@%:=-]/g, "\\$&");

  it("are byte for byte as before", async () => {
    for (const locale of LOCALES) {
      const b = box("real");
      const env = { ...b.env, ...locale };
      installedBy(b.checkout, "other");
      const npmCi = `  cd ${escaped(b.checkout)} && PATH=${escaped(path.dirname(b.chosen))}:"$PATH" npm ci`;
      const select = `  cd ${escaped(b.checkout)} && VITALS_NODE=${escaped(b.other)} npm run service:install`;
      assert.deepEqual(await macPrinted(b, env), [npmCi, select]);
      assert.deepEqual(await linuxPrinted(b, env), [npmCi]);
      fs.rmSync(path.join(b.checkout, "node_modules", "tsx"));
      assert.deepEqual(await macPrinted(b, env), [npmCi]);
    }
  });
});

describe("linux installer: the database module", POSIX_ONLY, () => {
  it("prints a whole npm ci line for a folder with letters beyond ASCII, and it repairs", async () => {
    for (const locale of LOCALES) {
      for (const shell of SHELLS) {
        const b = box("real", LETTERS);
        const env = { ...b.env, ...locale };
        installedBy(b.checkout, "other");
        const lines = await linuxPrinted(b, env);
        assert.equal(lines.length, 1, lines.join("\n"));
        const fix = await paste(shell, lines[0] ?? "", env);
        assert.equal(fix.code, 0, `${shell}: ${fix.stderr}`);
        assert.equal(fs.readFileSync(path.join(b.checkout, "node_modules", "better-sqlite3", "installed-by"), "utf8"), "chosen");
      }
    }
  });

  it("refuses a module installed by another Node, and its one line repairs it", async () => {
    const b = box("real");
    installedBy(b.checkout, "other");
    const script = path.join(b.checkout, "scripts", "linux", "service-install.sh");
    const r = await run("/bin/bash", [script], "/", b.env);
    assertRefused(b, r);
    const lines = commands(r.stderr);
    assert.equal(lines.length, 1, r.stderr);
    assert.match(lines[0] ?? "", /npm ci$/);
    const fix = await paste("/bin/bash", lines[0] ?? "", b.env);
    assert.equal(fix.code, 0, fix.stderr);

    // Without a credential the script stops here, before anything is written:
    // getting this far is passing the module check.
    const again = await run("/bin/bash", [script], "/", b.env);
    assert.equal(again.code, 1, again.stderr);
    assert.match(again.stderr, /no credential at /);
    assert.deepEqual(fs.readdirSync(b.home), []);
    assert.ok(!fs.existsSync(b.marker), "systemctl or loginctl was called");
  });
});

describe("windows installer: the database module", () => {
  it("refuses a module installed by another Node, and its one line repairs it", { skip: !WINDOWS && "needs Windows PowerShell" }, async () => {
    const root = tempRoot();
    const checkout = path.join(root, "it's a checkout");
    copyCheckout(checkout);
    standIn(checkout);
    const chosen = path.join(root, "chosen", "node.exe");
    fs.mkdirSync(path.dirname(chosen));
    fs.copyFileSync(process.execPath, chosen);
    const identity = (node: string): string => fs.realpathSync.native(node).toLowerCase();
    installedBy(checkout, identity(process.execPath));

    const bin = path.join(root, "bin");
    write(path.join(bin, "npm-stub.mjs"), `if (process.argv.slice(2).join(" ") !== "ci") process.exit(9);\n${NPM_CI}`);
    write(path.join(bin, "npm.cmd"), `@echo off\r\nnode "%~dp0npm-stub.mjs" %*\r\n`);
    const localAppData = path.join(root, "localappdata");
    fs.mkdirSync(localAppData);

    const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT ?? "C:\\Windows";
    const system32 = path.join(systemRoot, "System32");
    const powershellDir = path.join(system32, "WindowsPowerShell", "v1.0");
    const env: NodeJS.ProcessEnv = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !/^(path|psmodulepath|vitals_.*|stand_in_node)$/i.test(k)),
    );
    // bin before the real Node's folder, which has the real npm.cmd beside node.exe.
    env.Path = [bin, path.dirname(process.execPath), system32, systemRoot, powershellDir].join(";");
    env.LOCALAPPDATA = localAppData;
    env.VITALS_NODE = chosen;

    const powershell = path.join(powershellDir, "powershell.exe");
    const script = path.join(checkout, "scripts", "windows", "service-install.ps1");
    const install = (): Promise<Result> =>
      run(powershell, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script], root, env);
    const untouched = (r: Result): void => {
      assert.ok(!r.stdout.includes("task registered"), r.stdout);
      assert.ok(!r.stdout.includes("credential and store"), r.stdout);
    };

    const first = await install();
    assert.equal(first.code, 1, first.stderr);
    assert.ok(first.stderr.includes(`does not load under Node ${process.version} at ${chosen}.`), first.stderr);
    assert.ok(!first.stderr.includes("npm rebuild"), first.stderr);
    const lines = commands(first.stderr);
    assert.equal(lines.length, 1, first.stderr);
    const stop = first.stderr.split(/\r?\n/).filter((l) => /npm\.cmd run service:uninstall/.test(l));
    assert.equal(stop.length, 1, first.stderr);
    assert.match(stop[0] ?? "", /^\S/);
    untouched(first);

    const fix = await run(powershell, ["-NoProfile", "-Command", lines[0] ?? ""], root, env);
    assert.equal(fix.code, 0, fix.stderr);
    assert.equal(fs.readFileSync(path.join(checkout, "node_modules", "better-sqlite3", "installed-by"), "utf8"), identity(chosen));

    const second = await install();
    assert.equal(second.code, 1, second.stderr);
    assert.match(second.stderr, /dependencies missing/);
    assert.ok(!second.stderr.includes("does not load"), second.stderr);
    untouched(second);
    // Only ours: PowerShell may keep a cache of its own in there.
    assert.ok(!fs.existsSync(path.join(localAppData, "vitals")), "nothing of vitals was written");
  });
});

describe("installer advice", () => {
  it("no script tells the user to npm rebuild", () => {
    const scripts = path.join(REPO, "scripts");
    for (const name of fs.readdirSync(scripts, { recursive: true, encoding: "utf8" })) {
      const file = path.join(scripts, name);
      if (fs.statSync(file).isFile()) assert.ok(!fs.readFileSync(file, "utf8").includes("npm rebuild"), name);
    }
  });
});
