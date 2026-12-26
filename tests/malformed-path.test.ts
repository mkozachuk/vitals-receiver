import assert from "node:assert/strict";
import { once } from "node:events";
import net, { type AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { countInFlight } from "../src/restart.js";
import { envelope, harness, quantitySample, rows, TOKEN, WRONG_TOKEN, type Harness } from "./helpers.js";

/**
 * The path of a request decides nothing. A target that fastify's router cannot
 * decode, or cannot read as a path, is treated like any other wrong path. Each
 * case runs on such targets and on `/whatever`, and the two must not differ in
 * anything but the path on record.
 *
 * Everything goes over a real socket: `inject` parses the URL first, so it
 * would not send these targets as they are written here.
 */

const CONTROL = "/whatever";
const MALFORMED = [
  "/%zz", "/ingest%", "/a%C3", "/%ff", "/%2", "/%C0%80", "/%25%zz", "/ingest/%zz?x=%zz", "http://h/%zz", "ftp://h/x",
];
/** These have always worked, and must stay on record as they were sent. */
const ODD = ["/", "//ingest", "/ingest?x=%zz", "/a%C3%A9", "/../ingest", "http://h/ingest", "*"];

interface Request {
  method?: string;
  token?: string | null;
  body?: string;
}

const T0 = new Date("2026-09-19T12:00:00.000Z");
const BATCH = envelope({ isFinalBatch: true, samples: [quantitySample()] });

async function connect(h: Harness): Promise<net.Socket> {
  if (!h.ingest.server.listening) await h.ingest.listen({ host: "127.0.0.1", port: 0 });
  const socket = net.connect((h.ingest.server.address() as AddressInfo).port, "127.0.0.1");
  return socket.setEncoding("utf8").on("error", () => {});
}

/** Sends one request and returns the whole answer without its Date header. */
async function send(h: Harness, target: string, request: Request): Promise<string> {
  const { method = "POST", token = TOKEN, body = method === "GET" ? "" : BATCH } = request;
  const head = [`${method} ${target} HTTP/1.1`, "Host: h", "Connection: close", `Content-Length: ${body.length}`];
  if (token !== null) head.push(`x-vitals-token: ${token}`);
  const socket = await connect(h);
  let answer = "";
  socket.on("data", (text) => (answer += text));
  const closed = once(socket, "close");
  socket.write(`${head.join("\r\n")}\r\n\r\n${body}`);
  await closed;
  return answer.replace(/^date: .*\r\n/im, "");
}

interface Delivery {
  status: number;
  outcome: string;
  path: string;
  note: string | null;
}

/** Everything the requests left behind: answers, rows and log lines. */
async function run(target: string, env: Record<string, string>, requests: Request[]) {
  const h = harness(env, { now: () => T0 });
  try {
    const answers: string[] = [];
    for (const request of requests) answers.push(await send(h, target, request));
    const deliveries = rows<Delivery>(h.db, "SELECT * FROM deliveries ORDER BY id");
    return {
      answers,
      deliveries: deliveries.map((d) => ({ ...d, duration_ms: null })),
      samples: rows(h.db, "SELECT * FROM samples"),
      batches: rows(h.db, "SELECT * FROM batches"),
      quarantine: rows(h.db, "SELECT * FROM quarantine"),
      log: h.logLines,
    };
  } finally {
    await h.close();
  }
}

const missing: Request = { token: null };
const cases: [name: string, env: Record<string, string>, requests: Request[], expected: string[]][] = [
  ["a good batch is stored", {}, [{}], ["200 export"]],
  ["a wrong token is refused", {}, [{ token: WRONG_TOKEN }], ["401 unauthorised"]],
  ["a missing token is refused", {}, [missing], ["401 unauthorised"]],
  ["a body over the cap is refused", { VITALS_MAX_BODY_BYTES: "200" }, [{}], ["413 oversize"]],
  ["a body that is not JSON is quarantined", {}, [{ body: "nope" }], ["200 quarantined"]],
  ["the probe is answered", {}, [{ body: envelope({ connectivityTest: true }) }], ["200 probe"]],
  ["the address limit counts it", { VITALS_RATE_IP_MAX: "1" }, [{}, {}, {}], ["200 export", "429 rate-limited"]],
  ["the credential limit counts it", { VITALS_RATE_TOKEN_MAX: "1" }, [{}, {}], ["200 export", "429 rate-limited"]],
  [
    "the failed-auth budget counts it", { VITALS_RATE_AUTH_FAIL_MAX: "1" }, [missing, {}],
    ["401 unauthorised", "429 rate-limited"],
  ],
  ["a GET is unroutable", {}, [{ method: "GET" }], ["404 unroutable"]],
  ["a PUT is unroutable", {}, [{ method: "PUT" }], ["404 unroutable"]],
];

describe("a malformed path changes nothing", () => {
  for (const [name, env, requests, expected] of cases) {
    it(name, async () => {
      const control = await run(CONTROL, env, requests);
      assert.deepEqual(control.deliveries.map((d) => `${d.status} ${d.outcome}`), expected);
      for (const target of [...MALFORMED, ...ODD]) {
        const deliveries = control.deliveries.map((d) => ({
          ...d,
          path: target,
          note: d.note === `non-canonical path ${CONTROL}` ? `non-canonical path ${target}` : d.note,
        }));
        assert.deepEqual(await run(target, env, requests), { ...control, deliveries }, target);
      }
    });
  }

  it("the note names the path as it was sent, and /ingest has none", async () => {
    const note = async (target: string) => (await run(target, {}, [{}])).deliveries.map((d) => d.note);
    assert.deepEqual(await note("/%zz?q=%zz"), ["non-canonical path /%zz?q=%zz"]);
    assert.deepEqual(await note("/ingest"), [null]);
  });

  it("a held upload counts as in flight, and as interrupted once it breaks off", async () => {
    const until = async (what: string, done: () => boolean): Promise<void> => {
      const deadline = Date.now() + 10_000;
      while (!done()) {
        assert.ok(Date.now() < deadline, `not within 10 s: ${what}`);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    };
    for (const target of [CONTROL, "/%zz", "ftp://h/x"]) {
      const h = harness();
      const inFlight = countInFlight(h.ingest);
      const socket = await connect(h);
      try {
        socket.write(`POST ${target} HTTP/1.1\r\nHost: h\r\nx-vitals-token: ${TOKEN}\r\nContent-Length: 500\r\n\r\n{`);
        await until(`${target} in flight`, () => inFlight() === 1);
        socket.destroy();
        const logged = () => rows(h.db, "SELECT path, status, outcome FROM deliveries");
        await until(`${target} logged`, () => logged().length > 0 && inFlight() === 0);
        assert.deepEqual(logged(), [{ path: target, status: 499, outcome: "interrupted" }]);
      } finally {
        socket.destroy(); // or a failure above would leave close() waiting for it
        await h.close();
      }
    }
  });
});
