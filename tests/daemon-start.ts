import { spawn, type ChildProcess } from "node:child_process";
import { randomInt } from "node:crypto";
import net from "node:net";
import path from "node:path";

/**
 * The one copy of how a test starts the real daemon: choose two ports, start
 * `src/server.ts`, and try again with new ports when one of the two was taken
 * in between. Any other failed start throws at once, with the daemon's output.
 */

export interface Ports {
  ingestPort: number;
  readPort: number;
}

export interface DaemonRun {
  child: ChildProcess;
  out: string[];
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null; at: number }>;
  /** The child's "close": the process is gone and `out` is complete. */
  closed: Promise<void>;
}

const MAX_STARTS = 5;
const MAX_DRAWS = 200;
const START_LIMIT_MS = 15_000;
/** The real daemon's defaults. */
const LIVE_PORTS = [4780, 4781];

/** True when the port can be bound again, i.e. nothing is listening on it. */
export async function portIsFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.listen(port, "127.0.0.1", () => srv.close(() => resolve(true)));
  });
}

// Below 32768: from there up the system gives ports to any program that asks,
// so one of ours could be taken at any moment of the test.
export function drawPort(): number {
  return randomInt(1024, 32768);
}

/** Two different ports that are free now and not in `tried`. */
export async function choosePorts(draw: () => number = drawPort, tried: readonly number[] = []): Promise<Ports> {
  const found: number[] = [];
  for (let i = 0; i < MAX_DRAWS; i += 1) {
    const port = draw();
    if (LIVE_PORTS.includes(port) || tried.includes(port) || found.includes(port) || !(await portIsFree(port))) continue;
    found.push(port);
    if (found.length === 2) return { ingestPort: found[0]!, readPort: found[1]! };
  }
  throw new Error(`no two free ports in ${MAX_DRAWS} draws`);
}

/** `<root>/src/server.ts` with the given state dir, both listeners on loopback. */
export function spawnDaemon(root: string, state: string, ports: Ports, extra: NodeJS.ProcessEnv = {}): DaemonRun {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith("VITALS_") || k.startsWith("GIT_") || k.startsWith("NODE_TEST") || k === "NODE_OPTIONS") continue;
    env[k] = v;
  }
  Object.assign(env, {
    VITALS_STATE_DIR: state,
    VITALS_INGEST_HOST: "127.0.0.1",
    VITALS_INGEST_PORT: String(ports.ingestPort),
    VITALS_READ_HOST: "127.0.0.1",
    VITALS_READ_PORT: String(ports.readPort),
    ...extra,
  });
  const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), path.join(root, "src", "server.ts")], {
    cwd: root,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const out: string[] = [];
  child.stdout?.setEncoding("utf8").on("data", (c: string) => out.push(c));
  child.stderr?.setEncoding("utf8").on("data", (c: string) => out.push(c));
  child.on("error", (error) => out.push(`${error.message}\n`));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null; at: number }>((resolve) =>
    child.once("exit", (code, signal) => resolve({ code, signal, at: Date.now() })),
  );
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  return { child, out, exited, closed };
}

// Printed once both listeners are up, and only our child can print it. The port
// is never asked: an answer there may come from someone else.
const STARTED = /^vitals: started .*\n/m;
const IN_USE = /^vitals: failed to start: listen EADDRINUSE: address already in use \S+:(\d+)\r?$/m;

/** Whichever comes first: the started line, the end of the child, the limit. */
function outcome(run: DaemonRun): Promise<"up" | "closed" | "timeout"> {
  return new Promise((resolve) => {
    const started = (): boolean => STARTED.test(run.out.join(""));
    const done = (how: "up" | "closed" | "timeout"): void => {
      clearTimeout(timer);
      run.child.stdout?.off("data", look);
      run.child.stderr?.off("data", look);
      resolve(how);
    };
    const look = (): void => {
      if (started()) done("up");
    };
    const timer = setTimeout(() => done("timeout"), START_LIMIT_MS);
    run.child.stdout?.on("data", look);
    run.child.stderr?.on("data", look);
    void run.closed.then(() => done(started() ? "up" : "closed"));
    look();
  });
}

/** SIGKILL, and wait until the child is gone. */
async function end(run: DaemonRun): Promise<void> {
  const { child } = run;
  if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await run.exited;
  }
  child.stdout?.destroy();
  child.stderr?.destroy();
}

/** Starts the daemon that `launch` spawns, on new ports each time, until it is up. */
export async function startDaemon(
  launch: (ports: Ports) => DaemonRun | Promise<DaemonRun>,
): Promise<{ run: DaemonRun; ports: Ports }> {
  const tried: number[] = [];
  for (let start = 1; ; start += 1) {
    const ports = await choosePorts(drawPort, tried);
    tried.push(ports.ingestPort, ports.readPort);
    const run = await launch(ports);
    let up = false;
    try {
      const how = await outcome(run);
      if (how === "up") {
        up = true;
        return { run, ports };
      }
      const output = run.out.join("");
      if (how === "timeout") throw new Error(`the daemon did not start within ${START_LIMIT_MS} ms:\n${output}`);
      const taken = IN_USE.exec(output)?.[1];
      if (taken === undefined || ![ports.ingestPort, ports.readPort].includes(Number(taken))) {
        throw new Error(`the daemon did not start:\n${output}`);
      }
      if (start === MAX_STARTS) throw new Error(`the daemon did not start in ${MAX_STARTS} tries:\n${output}`);
    } finally {
      if (!up) await end(run);
    }
  }
}
