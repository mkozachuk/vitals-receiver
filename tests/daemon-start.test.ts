import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { REPO_ROOT } from "../src/startup.js";
import { mintToken } from "../src/token.js";
import { choosePorts, drawPort, spawnDaemon, startDaemon, type DaemonRun, type Ports } from "./daemon-start.js";

/**
 * The port choice and the retry of tests/daemon-start.ts, on the real daemon
 * with a temp state dir. A port is taken after it was chosen and before the
 * daemon starts, as another program would do it.
 */

/** Five starts in one test, and a busy machine can take seconds for each. */
const BOUND = { timeout: 120_000 };

interface Box {
  state: string;
  runs: DaemonRun[];
  ports: Ports[];
  /** A server on `port`, closed at the end of the test. */
  squat: (port: number, server?: net.Server) => Promise<void>;
  /** The real daemon on `ports`, killed at the end of the test. */
  spawn: (ports: Ports, extra?: NodeJS.ProcessEnv) => DaemonRun;
}

async function withBox(body: (box: Box) => Promise<void>, token = true): Promise<void> {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vitals-nb1181-")));
  const state = path.join(tmp, "state");
  const servers: net.Server[] = [];
  const box: Box = {
    state,
    runs: [],
    ports: [],
    squat: async (port, server = net.createServer()) => {
      await new Promise<void>((resolve, reject) => server.once("error", reject).listen(port, "127.0.0.1", () => resolve()));
      servers.push(server);
    },
    spawn: (ports, extra) => {
      box.ports.push(ports);
      const run = spawnDaemon(REPO_ROOT, state, ports, extra);
      box.runs.push(run);
      return run;
    },
  };
  try {
    if (token) mintToken(path.join(state, "token"));
    await body(box);
  } finally {
    for (const run of box.runs) {
      if (run.child.exitCode === null && run.child.signalCode === null) {
        run.child.kill("SIGKILL");
        await run.exited;
      }
    }
    for (const s of servers) await new Promise<void>((r) => s.close(() => r()));
    // Windows may hold the store for a moment after the process is gone.
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

describe("starting the daemon for a test", () => {
  it("a taken ingest port: a second start on other ports", BOUND, async () => {
    await withBox(async (box) => {
      const up = await startDaemon(async (p) => {
        if (box.runs.length === 0) await box.squat(p.ingestPort);
        return box.spawn(p);
      });
      assert.equal(box.runs.length, 2);
      assert.equal(up.run, box.runs[1]);
      assert.deepEqual(up.ports, box.ports[1]);
      assert.notEqual(up.ports.ingestPort, box.ports[0]!.ingestPort);
      assert.notEqual(up.ports.readPort, box.ports[0]!.readPort);
      assert.match(up.run.out.join(""), /^vitals: started /m);
    });
  });

  it("a taken read port that answers like a daemon: not taken for ours", BOUND, async () => {
    await withBox(async (box) => {
      let requests = 0;
      const foreign = http.createServer((_req, res) => {
        requests += 1;
        res.setHeader("content-type", "application/json");
        res.end('{"ok":true}');
      });
      const up = await startDaemon(async (p) => {
        if (box.runs.length === 0) await box.squat(p.readPort, foreign);
        return box.spawn(p);
      });
      assert.equal(box.runs.length, 2);
      assert.equal(up.run, box.runs[1]);
      assert.equal(requests, 0);
    });
  });

  it("the ingest port taken every time: five starts, then the daemon's error", BOUND, async () => {
    await withBox(async (box) => {
      const started = startDaemon(async (p) => {
        await box.squat(p.ingestPort);
        return box.spawn(p);
      });
      await assert.rejects(started, (error: Error) => {
        assert.match(error.message, /EADDRINUSE/);
        assert.ok(error.message.includes(`:${box.ports.at(-1)!.ingestPort}`), error.message);
        return true;
      });
      assert.equal(box.runs.length, 5);
    });
  });

  it("another start error: one start, no wait for the limit", BOUND, async () => {
    await withBox(async (box) => {
      const from = Date.now();
      await assert.rejects(startDaemon((p) => box.spawn(p)), /no credential at/);
      assert.ok(Date.now() - from < 15_000, `${Date.now() - from} ms`);
      assert.equal(box.runs.length, 1);
    }, false);
  });

  it("EADDRINUSE on a port that was not handed out: one start", BOUND, async () => {
    await withBox(async (box) => {
      const other = (await choosePorts()).ingestPort;
      await box.squat(other);
      await assert.rejects(
        startDaemon((p) => box.spawn(p, { VITALS_INGEST_PORT: String(other) })),
        (error: Error) => {
          assert.match(error.message, /EADDRINUSE/);
          assert.ok(error.message.includes(`:${other}`), error.message);
          return true;
        },
      );
      assert.equal(box.runs.length, 1);
    });
  });

  it("ports: never the live ones, free, different, below 32768", BOUND, async () => {
    await withBox(async (box) => {
      const { ingestPort: a, readPort: b } = await choosePorts();
      let taken = (await choosePorts()).ingestPort;
      while (taken === a || taken === b) taken = (await choosePorts()).ingestPort;
      await box.squat(taken);
      const draws = [4780, 4781, taken, a, a, b];
      const ports = await choosePorts(() => {
        const next = draws.shift();
        assert.ok(next !== undefined, "no draw left");
        return next;
      });
      assert.deepEqual(ports, { ingestPort: a, readPort: b });
      assert.deepEqual(draws, []);
      for (let i = 0; i < 2000; i += 1) {
        const port = drawPort();
        assert.ok(port >= 1024 && port <= 32767, String(port));
      }
    });
  });
});
