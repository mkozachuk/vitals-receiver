import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import type { Config } from "./config.js";
import { envelopeSchema, sampleSchema, SCHEMA_VERSION, type Sample } from "./envelope.js";
import { clientKey, createRateLimiter, tokenKey, trustProxyFn, type RateLimiter, type Refusal } from "./ratelimit.js";
import type { Outcome, Store } from "./store.js";
import { tokenMatches, type TokenSource } from "./token.js";

/**
 * The one rule this whole server hangs on: healthd never reads our response
 * body, and every 4xx we actually send (401, 404, bare 413 -- we never set
 * Retry-After) is a status healthd treats as permanent, so that batch is lost
 * for good. healthd does retry from its outbox, but only on no answer
 * (transport failure) and on 408/425/429/5xx (and a 413 carrying Retry-After),
 * for up to 7 days -- see healthd/Export/RetryDisposition.swift:80-120 and
 * healthd/Export/PendingWork.swift:31. That is why our internal-error 500 is
 * survivable and a 4xx is not.
 *
 *   - 2xx for anything we can persist, including bytes we cannot parse
 *     (those go to `quarantine` and are answered 200).
 *   - non-2xx ONLY for configuration errors the owner must see:
 *     401 (credential) and 413 (oversize).
 */

export interface IngestDeps {
  config: Config;
  store: Store;
  token: TokenSource;
  log?: (line: string) => void;
  /**
   * The clock stamped onto `received_at`, as a function for the reason the
   * read server's is one: this listener outlives its requests. Optional and
   * defaulting to the real clock, so `src/server.ts` passes nothing and the
   * live daemon is unchanged.
   *
   * It exists so a test can hold BOTH sides of the pipe at one instant.
   * `received_at` is the only timestamp in this store the sender does not
   * supply; leaving it on the wall clock while the read side is pinned makes
   * every delivery arrive from the future, which is its own kind of rot.
   */
  now?: () => Date;
}

interface RequestContext {
  receivedAt: string;
  remoteAddr: string | null;
  method: string;
  path: string;
  bytes: number;
  raw: Buffer;
  headers: Record<string, unknown>;
}

const CANONICAL_PATH = "/ingest";

const limiters = new WeakMap<FastifyInstance, RateLimiter>();

/** The ingest server's rate limiter, for tests that inspect its Maps. */
export function rateLimiterOf(app: FastifyInstance): RateLimiter | undefined {
  return limiters.get(app);
}

export function buildIngestServer(deps: IngestDeps): FastifyInstance {
  const { config, store, token } = deps;
  const log = deps.log ?? (() => {});
  const now = deps.now ?? (() => new Date());

  // logger: false already silences request logging; fastify 5 deprecates the
  // explicit disableRequestLogging option.
  const app = Fastify({
    bodyLimit: config.maxBodyBytes,
    logger: false,
    // X-Forwarded-For counts only from a peer VITALS_TRUST_PROXY names; with
    // the default `off`, req.ip is always the socket peer.
    trustProxy: trustProxyFn(config.trustProxy),
    // The path never decides anything here, so the router is not shown it.
    // fastify's router decodes the path before any hook runs, and answers one
    // it cannot decode (`/%zz`) or read as a path (`ftp://h/x`) with a bare
    // 400: no row, no log line, and healthd drops the batch. So every request,
    // not only a malformed one, is routed as the canonical path. `req.url` is
    // therefore always CANONICAL_PATH; the target the sender wrote is in
    // `req.originalUrl`, and that is what the delivery log records.
    rewriteUrl: () => CANONICAL_PATH,
  });

  // Take the body verbatim, whatever the Content-Type claims, and as bytes:
  // read as a string, everything that is not valid UTF-8 would be replaced
  // before we saw it. We parse JSON ourselves so that a parse failure can be
  // quarantined instead of becoming a 400 that destroys the batch.
  //
  // The "*" parser alone does not do that: fastify checks the header's syntax
  // before it picks a parser, and refuses a malformed value with the body
  // unread. So every request, not only a malformed one, is shown to fastify as
  // text/plain, and there is no second opinion here on what "malformed" means.
  // Assigning `req.headers` overlays the sender's headers and leaves
  // `req.raw.headers` as received; `context` reads those, so quarantine keeps
  // the Content-Type the sender wrote.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("*", { parseAs: "buffer" }, (_req, body, done) => done(null, body));
  app.addHook("onRequest", (req, _reply, done) => {
    req.headers = { "content-type": "text/plain" };
    done();
  });

  app.addHook("onSend", async (_req, reply) => {
    void reply.header("x-content-type-options", "nosniff");
    void reply.header("content-security-policy", "default-src 'none'");
  });

  // Rate limits (src/ratelimit.ts), checked in onRequest: before the body is
  // read, before routing (so the 404 handler is covered), before auth. A 429
  // is one of the statuses healthd retries, honouring Retry-After: it delays
  // a batch, never destroys it. A refusal writes at most one delivery row and
  // two log lines per bucket per window, so a flood cannot fill disk or log.
  const limiter = createRateLimiter(
    {
      windowMs: config.rateWindowSeconds * 1000,
      ipMax: config.rateIpMax,
      tokenMax: config.rateTokenMax,
      authFailMax: config.rateAuthFailMax,
      authFailWindowMs: config.rateAuthFailWindowSeconds * 1000,
      maxKeys: config.rateMaxKeys,
    },
    (summary) => {
      log(
        `${new Date(summary.at).toISOString()} 429 rate-limited ${summary.kind} ${summary.name} ×${summary.refused}` +
          ` window=${new Date(summary.windowStart).toISOString()}`,
      );
    },
  );

  // One clock read per request, taken in onRequest and reused for
  // `received_at`: the limiter and the store see the same instant, and a
  // pinned test clock advances exactly as it did before the limiter existed.
  const arrivedAt = new WeakMap<FastifyRequest, Date>();
  const arrival = (req: FastifyRequest): Date => arrivedAt.get(req) ?? now();

  limiters.set(app, limiter);

  const refuse = (req: FastifyRequest, reply: FastifyReply, refusal: Refusal): FastifyReply => {
    if (refusal.first) {
      const receivedAt = arrival(req).toISOString();
      store.recordDelivery({
        receivedAt,
        remoteAddr: req.ip ?? null,
        method: req.method,
        path: req.originalUrl,
        status: 429,
        bytes: 0,
        outcome: "rate-limited",
        note: `rate-limited ${refusal.kind} ×1 first ${refusal.name}`,
      });
      log(
        `${receivedAt} 429 rate-limited ${refusal.kind} ${refusal.name} ×1 first` +
          ` retry-after=${refusal.retryAfterSeconds} from=${req.ip ?? "?"}`,
      );
    }
    return reply
      .code(429)
      .header("retry-after", String(refusal.retryAfterSeconds))
      .send({ ok: false, error: "rate limited" });
  };

  app.addHook("onRequest", async (req, reply) => {
    const at = now();
    arrivedAt.set(req, at);
    const t = at.getTime();
    const client = clientKey(req.ip ?? "");
    // 1. A client that has spent its failed-auth budget is refused outright,
    //    whatever it presents: no 401 row, no credential check.
    // 2. Every request counts against its client.
    const early = limiter.checkAuthBudget(client, t) ?? limiter.checkIp(client, t);
    if (early !== null) return refuse(req, reply, early);
    // 3. A matching credential counts against itself, wherever it comes from.
    //    The key is its hash; the credential never becomes a Map key.
    if (config.rateTokenMax > 0) {
      const presented = req.headers[config.tokenHeader];
      if (tokenMatches(token.current(), presented)) {
        const value = (Array.isArray(presented) ? presented[0] : presented) as string;
        const refusal = limiter.checkToken(tokenKey(value), t);
        if (refusal !== null) return refuse(req, reply, refusal);
      }
    }
    return undefined;
  });

  const context = (req: FastifyRequest): RequestContext => {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    return {
      receivedAt: arrival(req).toISOString(),
      remoteAddr: req.ip ?? null,
      method: req.method,
      path: req.originalUrl,
      bytes: raw.length,
      raw,
      headers: req.raw.headers,
    };
  };

  // Both rows or neither: a delivery row that says `200 quarantined` while the
  // bytes were not kept would log an answer that was never given.
  const quarantine = (ctx: RequestContext, reason: string, detail: string | null): void => {
    store.db.transaction(() => {
      const deliveryId = store.recordDelivery({
        receivedAt: ctx.receivedAt,
        remoteAddr: ctx.remoteAddr,
        method: ctx.method,
        path: ctx.path,
        status: 200,
        bytes: ctx.bytes,
        outcome: "quarantined",
        note: reason,
      });
      store.recordQuarantine({
        receivedAt: ctx.receivedAt,
        remoteAddr: ctx.remoteAddr,
        reason,
        detail,
        headers: ctx.headers,
        body: ctx.raw,
        deliveryId,
      });
    })();
    log(`${ctx.receivedAt} 200 quarantined reason=${reason} bytes=${ctx.bytes} from=${ctx.remoteAddr ?? "?"}`);
  };

  const handler = async (req: FastifyRequest, reply: FastifyReply): Promise<unknown> => {
    const startedNs = process.hrtime.bigint();
    const ctx = context(req);
    const elapsedMs = (): number => Number((process.hrtime.bigint() - startedNs) / 1_000_000n);

    // 1. Credential. A wrong or missing one is a configuration error the
    //    owner has to see, so it is one of the only two non-2xx answers.
    if (!tokenMatches(token.current(), ctx.headers[config.tokenHeader])) {
      store.recordDelivery({
        receivedAt: ctx.receivedAt,
        remoteAddr: ctx.remoteAddr,
        method: ctx.method,
        path: ctx.path,
        status: 401,
        bytes: ctx.bytes,
        outcome: "unauthorised",
        durationMs: elapsedMs(),
        note: ctx.headers[config.tokenHeader] === undefined ? "no credential header" : "credential mismatch",
      });
      log(`${ctx.receivedAt} 401 unauthorised bytes=${ctx.bytes} from=${ctx.remoteAddr ?? "?"}`);
      limiter.noteAuthFailure(clientKey(req.ip ?? ""), arrival(req).getTime());
      return reply.code(401).send({ ok: false, error: "unauthorised" });
    }

    // 2. Bytes we cannot turn into JSON are still health data. Keep them.
    let parsed: unknown;
    try {
      parsed = JSON.parse(ctx.raw.toString("utf8"));
    } catch (err) {
      quarantine(ctx, "unparseable-json", err instanceof Error ? err.message : String(err));
      return reply.code(200).send({ ok: true, stored: 0, quarantined: 1 });
    }

    // 3. A schemaVersion we do not know. payload.md says reject; we keep the
    //    bytes and answer 200 instead, because rejecting means the data is
    //    gone forever. The quarantine count is surfaced on /healthz.
    const version = (parsed as { schemaVersion?: unknown } | null)?.schemaVersion;
    if (version !== SCHEMA_VERSION) {
      quarantine(ctx, "unknown-schema-version", `schemaVersion=${JSON.stringify(version)}`);
      return reply.code(200).send({ ok: true, stored: 0, quarantined: 1 });
    }

    // 4. Envelope shape.
    const envelopeResult = envelopeSchema.safeParse(parsed);
    if (!envelopeResult.success) {
      const detail = envelopeResult.error.issues
        .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
        .join("; ");
      quarantine(ctx, "bad-envelope", detail);
      return reply.code(200).send({ ok: true, stored: 0, quarantined: 1 });
    }
    const envelope = envelopeResult.data;

    // 5. The connectivity probe: acknowledge, record nothing but the
    //    delivery. A probe that somehow carries samples is treated as an
    //    export -- we never bin samples over a flag.
    if (envelope.connectivityTest && envelope.samples.length === 0) {
      store.recordDelivery({
        receivedAt: ctx.receivedAt,
        remoteAddr: ctx.remoteAddr,
        method: ctx.method,
        path: ctx.path,
        status: 200,
        bytes: ctx.bytes,
        outcome: "probe",
        exportId: envelope.exportId,
        batchSequence: envelope.batchSequence,
        durationMs: elapsedMs(),
      });
      log(`${ctx.receivedAt} 200 probe bytes=${ctx.bytes} from=${ctx.remoteAddr ?? "?"}`);
      return reply.code(200).send({ ok: true, probe: true });
    }

    // 6. Samples, one at a time: one malformed sample must not cost the 999
    //    good ones beside it.
    const valid: Sample[] = [];
    const rejected: { index: number; detail: string; value: unknown }[] = [];
    envelope.samples.forEach((candidate, index) => {
      const result = sampleSchema.safeParse(candidate);
      if (result.success) {
        valid.push(result.data);
      } else {
        rejected.push({
          index,
          detail: result.error.issues.map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`).join("; "),
          value: candidate,
        });
      }
    });

    const result = store.storeBatch(envelope, valid, ctx.receivedAt, ctx.bytes, rejected.length);

    const notes: string[] = [];
    if (ctx.path !== CANONICAL_PATH) notes.push(`non-canonical path ${ctx.path}`);
    if (result.drift !== null) notes.push(result.drift);
    if (result.duplicates > 0) notes.push(`${result.duplicates} duplicate sample(s)`);

    // Together again, so that a retry after a 500 cannot quarantine the same
    // samples twice. The good samples above are already safe on their own.
    store.db.transaction(() => {
      if (rejected.length > 0) {
        store.recordQuarantine({
          receivedAt: ctx.receivedAt,
          remoteAddr: ctx.remoteAddr,
          reason: "bad-sample",
          detail: rejected.map((r) => `[${r.index}] ${r.detail}`).join(" | "),
          headers: ctx.headers,
          body: Buffer.from(JSON.stringify(rejected.map((r) => r.value))),
        });
      }
      store.recordDelivery({
        receivedAt: ctx.receivedAt,
        remoteAddr: ctx.remoteAddr,
        method: ctx.method,
        path: ctx.path,
        status: 200,
        bytes: ctx.bytes,
        sampleCount: envelope.samples.length,
        storedCount: result.stored,
        duplicateCount: result.duplicates,
        rejectedCount: rejected.length,
        outcome: "export",
        exportId: envelope.exportId,
        batchSequence: envelope.batchSequence,
        durationMs: elapsedMs(),
        note: notes.length === 0 ? null : notes.join(" | "),
      });
    })();
    log(
      `${ctx.receivedAt} 200 export export=${envelope.exportId} seq=${envelope.batchSequence}` +
        ` final=${envelope.isFinalBatch} samples=${valid.length} stored=${result.stored}` +
        ` duplicates=${result.duplicates} rejected=${rejected.length} bytes=${ctx.bytes}`,
    );

    return reply
      .code(200)
      .send({ ok: true, stored: result.stored, duplicates: result.duplicates, quarantined: rejected.length > 0 ? 1 : 0 });
  };

  // The one route takes a POST to any path, because `rewriteUrl` above sends
  // them all here. A typo in the endpoint the owner types into the phone must
  // not cost an export: we take the data and record the path we were called on.
  app.post(CANONICAL_PATH, handler);

  app.setNotFoundHandler((req, reply) => {
    const ctx = context(req);
    store.recordDelivery({
      receivedAt: ctx.receivedAt,
      remoteAddr: ctx.remoteAddr,
      method: ctx.method,
      path: ctx.path,
      status: 404,
      bytes: ctx.bytes,
      outcome: "unroutable",
      note: "not a POST",
    });
    return reply.code(404).send({ ok: false, error: "this port accepts POST only", endpoint: CANONICAL_PATH });
  });

  app.setErrorHandler((error: unknown, req, reply) => {
    const ctx = context(req);
    const tooLarge = (error as { code?: string }).code === "FST_ERR_CTP_BODY_TOO_LARGE";
    // The sender went away, or broke the HTTP, before the body was complete:
    // Node destroys the request stream with an error, and fastify hands us that
    // same object. Only identity tells it from a failure of ours. Any error can
    // say "aborted", and a sender can also leave after we have failed.
    const cut = error instanceof Error && error === req.raw.errored;
    const outcome: Outcome = tooLarge ? "oversize" : cut ? "interrupted" : "error";
    const message = cut
      ? "the request broke off before its body was complete"
      : error instanceof Error
        ? error.message
        : String(error);
    // 499 is for the log only and must never be sent: nobody is there to read an
    // answer, but if somebody were, healthd would drop the batch on a 4xx and
    // retry it on a 500.
    const status = tooLarge ? 413 : 500;
    const loggedStatus = cut ? 499 : status;
    store.recordDelivery({
      receivedAt: ctx.receivedAt,
      remoteAddr: ctx.remoteAddr,
      method: ctx.method,
      path: ctx.path,
      status: loggedStatus,
      bytes: Number(req.headers["content-length"] ?? ctx.bytes),
      outcome,
      note: tooLarge ? `body over ${config.maxBodyBytes} bytes` : message,
    });
    log(`${ctx.receivedAt} ${loggedStatus} ${outcome} ${message}`);
    return reply.code(status).send({ ok: false, error: tooLarge ? "payload too large" : "internal error" });
  });

  return app;
}
