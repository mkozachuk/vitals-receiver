import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { REPO_ROOT } from "../src/startup.js";

/**
 * npm 12 runs a dependency's install script only when `allowScripts` in
 * package.json allows it. It skips a stale pin silently (`npm ci` still exits
 * 0), and better-sqlite3 then does not open.
 */

const read = (name: string) => JSON.parse(fs.readFileSync(path.join(REPO_ROOT, name), "utf8"));

describe("allowScripts in package.json", () => {
  it("allows the locked version of every install script, and nothing that is not locked", () => {
    const allowed: Record<string, unknown> = read("package.json").allowScripts ?? {};
    const packages: Record<string, { version: string; dev?: boolean; hasInstallScript?: boolean }> =
      read("package-lock.json").packages;
    const locked = Object.entries(packages)
      .filter(([, entry]) => entry.hasInstallScript)
      .map(([key, entry]) => {
        const name = key.split("node_modules/").at(-1)!;
        return { name, id: `${name}@${entry.version}`, dev: entry.dev === true };
      });
    const remove = (key: string): string => `npm pkg delete 'allowScripts[${key}]'`;

    const problems: string[] = [];
    for (const { name, id, dev } of locked) {
      if (dev || allowed[id] === true) continue;
      // `approve-scripts` refuses while a `false` stands, so that goes first.
      const steps = [id, name].filter((key) => allowed[key] === false).map(remove);
      steps.push(`npm approve-scripts ${name}`);
      problems.push(`${id}: npm 12 will not run its install script. Repair (npm 11.21 or 12): ${steps.join(" && ")}`);
    }
    for (const key of Object.keys(allowed)) {
      if (locked.some(({ id }) => id === key)) continue;
      problems.push(`${key}: this allowScripts entry matches nothing in package-lock.json. Repair: ${remove(key)}`);
    }
    assert.deepEqual(problems, []);
  });
});
