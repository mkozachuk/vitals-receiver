# vitals

**What it is.** A self-hosted receiver for Apple Health exports. An iPhone app
POSTs batches of HealthKit samples to a port on your LAN; vitals stores them in
SQLite outside the repo and serves a loopback dashboard — activity rings, the
week, metric cards — plus an ops page that says whether the pipe is alive.

**What it needs.** Node 22, 24 or 26. `npm ci` installs the `better-sqlite3`
module for the Node that runs it, so after switching to another major version,
run `npm ci` again. npm 12 works too; its warning about blocked install scripts
of `esbuild` and `fsevents` is expected and needs no action.
The always-on service is a systemd user unit on Linux (see [Linux
(systemd)](#linux-systemd)) or a per-user scheduled task on Windows (see
[Windows](#windows)); CI installs and verifies both. On macOS it is a
LaunchAgent that needs launchagent-kit (`lak`), which is not published yet;
without it, the receiver runs in a terminal window.
The sender is the [healthd iOS app](https://apps.apple.com/app/apple-store/id6820677924?pt=129585281&ct=gh-readme&mt=8) — or anything that speaks
the contract vendored in [`docs/payload.md`](docs/payload.md).

**Try it with no phone.** Synthetic data, a throwaway store, Ctrl-C to stop:

    npm ci && npm run demo    # then open http://127.0.0.1:4790/

**Let an agent set it up.** Paste the prompt from
https://healthd.app/self-host-prompt.txt into a coding agent: it covers macOS,
Linux, Windows and a VPS with https. There is also an
agent skill for macOS, Linux and Windows on the home network,
[`skills/healthd-dashboard/`](skills/healthd-dashboard/SKILL.md). `skills/` is
MIT-0, the rest MIT.

---

The rest of this document is written to the same standard as the payload
contract: enough to reimplement or operate the endpoint without reading the
source. It is a monitor with a store attached, not an analytics product.

---

## The one rule

**healthd never reads our response body, and it never retries a 4xx we send.** One
request at a time, a 60s timeout on a batch's first attempt (15s on a retry),
redirects refused, any 2xx is success. What happens after a failure depends
only on the status we sent ([`docs/payload.md`](docs/payload.md), *The caveat
that matters*):

- no answer, `408`, `425`, `429`, any `5xx`, or a `413` carrying `Retry-After`:
  the phone keeps the batch's bytes in an on-device outbox and retries them
  under the same `exportId` and `batchSequence`, backing off from 15 minutes to
  an hour, for up to seven days;
- `400`, `401`, `403`, `404`, `405`, `422`, any `3xx`, a bare `413`, or anything
  else: the batch is dropped the moment we answer, and nothing on the phone
  tries it again.

So a 4xx from us is not a complaint. It is permanent data loss.

Everything below follows from that sentence:

1. **2xx for anything we can persist** — including bytes we cannot parse and a
   `schemaVersion` we do not know. Those go to the `quarantine` table verbatim
   and are answered `200`. Answering `400` on an unrecognised shape would be a
   principled way to throw health data in the bin.
2. **Non-2xx only for the two configuration errors the owner must see:** `401`
   (credential) and `413` (body over the cap). Neither is recoverable by being
   polite about it, and both are the owner's to fix.
3. **Our own observability is the product.** The sender is blind to our body, so
   everything we learn about a delivery goes into a table, not into a response.
   That is what the dashboard reads.

If you are changing a status code in `src/ingest.ts`, meet rule 1 first. A new
4xx anywhere on the ingest path (anything but `408`, `425`, `429` or a `413`
with `Retry-After`) silently deletes health data that will never be sent again.
A `5xx` is retried, which does not make it a free tool — see Open decisions.

---

## The two listeners, and why they are separate

| | ingest | read |
|---|---|---|
| bind | `0.0.0.0:4781` — LAN | `127.0.0.1:4780` — loopback |
| methods | `POST` only (everything else 404) | `GET`/`HEAD` only (everything else 405), plus `POST /api/restart` |
| auth | the phone's credential header | none of its own |
| who talks to it | **the phone, directly** | the browser on the Mac; optionally the LAN through a portal |
| proxied by a portal | **never** | optional — e.g. `:7778`, behind the portal's basic auth |

One process, two Fastify instances, one store.

"The portal" below is an optional LAN reverse proxy with its own login. The
author runs Synapse, a private portal that is not part of this repo; any proxy
that can allowlist GET routes plays the same role, and vitals needs none.

They are split because the two credentials must not meet. The portal password
can never be replayed into the ingest path, because nothing the portal can reach
points at 4781 — vitals' portal registry entry names only `127.0.0.1:4780`, with
`defaultAction: "deny"` and a four-route GET allowlist (`/`, `/assets/…`,
`/healthz`, `/api/summary`; `/pipe` and `/api/fitness` are not on it). And the
phone's token can
never read the data back, because the read listener does not receive the token
source as a dependency at all: it cannot leak what it never holds.

**Ingest is never proxied.** If you ever find yourself adding a route to the
portal entry that reaches 4781, that is the moment both separations stop being
true.

---

## Setting up the phone

In healthd, on the phone, set the destination to one of these:

```
http://<lan-ip>:4781/ingest          # the Mac's LAN address today
http://<bonjour-name>:4781/ingest    # the same machine, by name
```

Prefer the second one. A LAN address is usually a DHCP lease: the router can
hand the Mac a different one after a reboot or a lease expiry, and when it
does, the phone keeps POSTing into an address that now belongs to something else
— or to nothing — and healthd can tell you exports are failing, not that the
address moved, because from its side a failed export is just a failed export.
`<bonjour-name>` is the Mac's Bonjour name, shown as *Local hostname* in System
Settings → General → Sharing (`scutil --get LocalHostName` prints its first
label). macOS advertises it itself and re-advertises it with whatever address
the machine currently holds. It survives the lease change; the literal IP does
not.

It is advertised by macOS, not by anything in this project or in a portal — so
it also survives the portal being down. (If a portal advertises names of its
own, those describe the portal, not this endpoint. Do not point the phone at
them.)

Then the credential, in healthd's own header field:

```
header name:   x-vitals-token
header value:  the contents of the file below, pasted exactly
```

```
~/Library/Application Support/vitals/token
```

Read it with `cat "$HOME/Library/Application Support/vitals/token"` and type it
into the phone. On Linux the file is `~/.config/vitals/token` (XDG; see
[Linux (systemd)](#linux-systemd)): `cat "${XDG_CONFIG_HOME:-$HOME/.config}/vitals/token"`. The file is mode `600`, minted by `npm run token:mint`, and its
value appears nowhere else: not in this repo, not in a commit, not in a log line,
not in any response body. Rotating it means re-minting and re-typing it on the
phone — `npm run token:mint -- --force`, because without `--force` it refuses
to overwrite an existing credential. The server picks up the new value without
a restart (it re-reads the file when the mtime changes).

The header name is configurable — `VITALS_TOKEN_HEADER`, compared
case-insensitively — but it must match what is typed in the app. The comparison
of the value is constant-time over SHA-256 digests, so neither the value nor its
length is measurable by timing.

Finally, tap **Save & Test Connection** on healthd's destination screen. That
sends the connectivity probe:
the same envelope, empty, `connectivityTest: true`. We answer `200`, record a
delivery row and store no samples — and a status tile reading `/healthz` goes from
`NOTHING EVER` to green within one poll. That is the whole install, verified
from the device that will actually be sending.

---

## The response contract

Every response the ingest listener can produce. This is the operator-facing
contract: healthd keeps at most the status code and never reads the body, so
this table is for you, reading the delivery log, not for the phone.

### Ingest — `POST http://<host>:4781/ingest`

| status | body | when | what it means |
|---|---|---|---|
| `200` | `{"ok":true,"probe":true}` | `connectivityTest: true` with no samples | Test connection worked. One delivery row, outcome `probe`, nothing stored. |
| `200` | `{"ok":true,"stored":N,"duplicates":D,"quarantined":0}` | a valid batch | `stored` is newly inserted rows from this request. `duplicates` are valid samples already present by `uuid`, plus HeartRate samples already present by `content_id`. |
| `200` | `{"ok":true,"stored":N,"duplicates":D,"quarantined":1}` | a valid batch carrying some malformed samples | The good new samples are stored, duplicates are counted, and malformed samples are kept in `quarantine` with the reason, as re-encoded JSON rather than the bytes that arrived. One bad sample never costs the 999 good ones beside it. |
| `200` | `{"ok":true,"stored":0,"quarantined":1}` | body is not JSON, or `schemaVersion` is not 1, or the envelope does not match | The raw bytes are kept in `quarantine`, headers minus the credential, with a reason (`unparseable-json`, `unknown-schema-version`, `bad-envelope`). Deliberately not a 4xx: see The one rule. `quarantined24h` on `/healthz` is how you find out. |
| `401` | `{"ok":false,"error":"unauthorised"}` | credential header missing or wrong | The only non-2xx the phone will realistically hit. Logged with the remote address; counted as `unauthorised24h` and shown on the tile as `N refused 24h`. **This data is gone**: healthd drops a batch answered `401` and never retries it — fix the header in the app and re-export. |
| `413` | `{"ok":false,"error":"payload too large"}` | body over `VITALS_MAX_BODY_BYTES` (2 MB) | Should not happen: healthd caps a batch at 1000 samples and under 1 MB. If it fires, raise the cap rather than shrug — vitals sends no `Retry-After` with it, so healthd treats it as permanent and the batch is lost. |
| `429` | `{"ok":false,"error":"rate limited"}` + `Retry-After: <seconds>` | a client address, the credential, or an address's failed-auth budget is over its limit (see [Rate limits](#rate-limits)) | healthd retries a `429` and waits the `Retry-After` it is given: the batch is delayed, not lost. At most one delivery row (outcome `rate-limited`) per limit per window, however many requests were refused. |
| `404` | `{"ok":false,"error":"this port accepts POST only","endpoint":"/ingest"}` | any non-POST | You, with a browser. This port has no dashboard, no `/healthz`, nothing to read. Logged with outcome `unroutable`. |
| `500` | `{"ok":false,"error":"internal error"}` | an unexpected failure | A bug. Unlike every `200` above, **the body is not kept** — only the delivery row is, with outcome `error`, counted as `errors24h` on `/healthz` and on `/pipe`. Rows logged before that outcome existed keep `quarantined` with status `500`, so `quarantined24h` can include them for a day after the update. One exception: the good samples of a batch are stored before the delivery is logged, so when only that last step fails they are already in the store, and the retry counts them as `duplicates`. healthd retries a `5xx` with backoff for up to seven days, so the same bytes may arrive again under the same `exportId` and `batchSequence`; if the retry hits the same bug, or the seven days run out, the batch is gone. Treat it as a defect, not as weather. |
| none | none | the upload broke off before its body was complete: the phone lost the network, or the connection was closed | Weather, not a defect. We send no answer. The delivery row has outcome `interrupted` and status `499`, a number used only in the log. It is not counted in `errors24h`, it is not a delivery, and nothing of the body is kept. healthd got no answer, so it sends the batch again. If the HTTP itself is broken (a bad chunk size, for example), Node answers a bare `400` by itself before our code can; the row is the same, but a sender that reads that `400` has an answer, and healthd does not retry a `400`. |

**A POST to the wrong path is still accepted.** `/ingest` is canonical, but any
path is routed to the same handler and the path actually used is recorded on the
delivery row (`non-canonical path /whatever`). A typo in the endpoint typed on a
phone keyboard must not cost an export; it should be visible instead, and it is.

### What lands in the store

- **Deduplication is on `uuid`, insert-once.** A repeated sample does not rewrite
  `export_id` or `received_at`; those fields describe when this receiver first
  stored that row. The duplicate request is counted on its delivery row instead.
- **HeartRate also deduplicates on `content_id`.** healthd (via HealthKit) has been
  observed re-minting `uuid` for identical HeartRate content, producing about
  12 stored rows per real reading. For HeartRate only, `content_id` is unique and
  repeated content becomes `duplicates`. Other types are not deduped this way:
  `id` collides by design for them (720 real samples carried 195 distinct ids).
- **A run is one `exportId`.** Batches carry `batchSequence` from 1 and
  `isFinalBatch` on the last. A run that stops without its final batch, and then
  goes quiet for `VITALS_TRUNCATED_AFTER_MINUTES` (60), is **truncated**: the
  partial is kept, counted, surfaced on the page and on the tile, and never
  deleted. Truncated is not invalid.
- **A truncated run can still complete.** healthd retries a failed batch for
  up to seven days under the same `exportId` and `batchSequence`, and every
  batch that lands recomputes its run from the `batches` table — so a run that
  was truncated stops being truncated the moment its missing batches arrive.
- **The sender's occasion is stored, and `/pipe` reads it.** healthd
  publishes `basis` (`window` or `anchor`), `occasionStart` and `occasionEnd`
  alongside the window. All three are accepted, normalised to UTC and kept on
  the run's row; all three are nullable, because a healthd older than the
  change sends none of them and an absent field is stored as `NULL` rather than
  guessed. The runs list on `/pipe` shows a run's occasion as its span, and
  falls back to the run's window for a run first seen without one; the drift
  check below compares the occasion. `basis` is kept but nothing reads it yet.
  An unrecognised `basis` value is stored verbatim, never rejected: binning
  real samples over one metadata word we do not read would be the same bad
  trade the quarantine rule already refuses.
- **Run-metadata drift** — a later batch of the same `exportId` claiming a
  different `generatedAt`, or a different occasion when both the run and the
  batch carry one — is noted on the delivery, the run keeps the values of the
  batch that opened it, and the samples are stored normally. The window is
  never compared: on `basis: "anchor"` it is each batch's own bracket by
  design, so the run's `window_start`/`window_end` hold its extent — the
  earliest start and the latest end over its batches, order-free and unmoved
  by a replay. Until slice 6 the check compared the window instead; measured
  then on a two-batch anchored run, that displayed a 1-hour window for a run
  truly spanning 190 hours and put one false drift note on the second batch.
  Storing the occasion before anything read it is what made the fix possible.

### Read — `http://127.0.0.1:4780` (and, for the allowlisted routes, `:7778` through the portal)

| route | status | notes |
|---|---|---|
| `GET /` | `200` | The fitness page: today's rings, the week, the metric cards. See [The dashboard](#the-dashboard). |
| `GET /pipe` | `200` | Delivery health: the log, the runs, per-type freshness, quarantine. The ops page; a run's span is its occasion when it carries one. |
| `GET /healthz` | `200` / `503` | `503` when the store will not take the probe row — the one read route that writes, which is how `dbWritable` is proved rather than assumed. `startedAt` is when this process started (ISO, UTC) — the same instant as the one `vitals: started <ISO> commit <rev>` line it logs at startup — so a day with no deliveries reads as a receiver gap (started after it) or a phone gap (up throughout). `sha` is the full commit this process is running (40 hex), resolved once at start and held, so it does not move when the checkout does; `null` if it could not be resolved (one `WARNING` line in the log). `<rev>` in the startup line is its first 12 characters. `errors24h` counts the requests logged with status `500` in the last 24 hours. An upload cut off midway is not one of them; rows logged for such uploads before the update that introduced `interrupted` still count for one more day. `sha` and `errors24h` are the two keys added since the tile was built; the tile reads neither. |
| `GET /api/summary` | `200` | The entire `/pipe` model as JSON — same numbers, same code path, so the page and anything reading it cannot drift. |
| `GET /api/fitness` | `200` | The same, for `/`. |
| `GET /assets/app.css` | `200` | The fitness stylesheet. |
| `GET /assets/pipe.css` | `200` | The ops stylesheet. |
| `POST /api/restart` | `200` / `409` / `4xx` | Restarts the daemon: `200 {"restarting":true,"exit_code":75}`, then the same stop as `SIGTERM` and exit 75, and launchd's `KeepAlive` starts the code now on disk. Only when the read listener is bound to loopback (otherwise `404`). Refused, with nothing armed, `{"error":"restart_refused","field":…}`: `403` unless there is exactly one `Host` of `127.0.0.1:<port>`/`localhost:<port>`, `403` on any `Origin` or a `Sec-Fetch-Site` other than `none`, `415` unless `Content-Type: application/json`, `413` over 1024 bytes, `400` unless the body is a JSON object whose only member is an optional boolean `force`. `409 {"error":"ingest in progress","inFlight":n}` while the phone is mid-delivery; `{"force":true}` overrides that, with a `WARNING` line; the forced stop is bounded by the drain cap (`VITALS_DRAIN_CAP_SECONDS`, 10 s). See [Restart / deploy](#restart--deploy-nyx-path). Never proxied: the portal entry is a GET allowlist. |
| anything else not `GET`/`HEAD` | `405` | `Allow: GET, HEAD`, refused before routing, so a route added later cannot quietly become writable. |
| any other path | `404` | Body lists the routes above. |

---

## Operating it

### Install

```bash
cd vitals
npm ci
npm run token:mint        # writes ~/Library/Application Support/vitals/token, mode 600
npm run service:install   # installs and starts the LaunchAgent, then verifies it
```

If `better-sqlite3` does not load under the Node the installer picks, it stops
and prints the `npm ci` command that repairs it.

`service:install` takes no arguments, or `--print-node` alone (below); anything
else stops it before anything is changed (exit 2).

The service scripts (`service:install`, `service:uninstall`, `service:verify`)
need launchagent-kit, a separate tool whose `lak` command renders, lints,
loads, unloads and checks the LaunchAgent; vitals no longer calls `launchctl`
itself. launchagent-kit is **not published** at the moment. `lak` is found by
one rule, shared by all three scripts (`scripts/_lak.sh`): `$LAK` if set and
non-empty, else `lak` on `PATH` — there is no default location. If neither
gives an executable file the script stops with one line naming `LAK` and
`PATH`, before it touches anything.

Without launchagent-kit, skip `npm run service:install` and run the daemon
yourself — see [Running it in the foreground](#running-it-in-the-foreground)
(`npm start`). Nothing restarts it for you then: no launchd job, no
`KeepAlive`, and `npm run restart` / `POST /api/restart` assume the LaunchAgent.

`service:install` is idempotent and refuses to install something broken: it picks
node >= 22 deliberately (`better-sqlite3` loads only under the major version it
was installed with) and **proves the choice by loading the native module with
the exact binary it is about to write into the plist**, and refuses to continue
without a credential file. A reinstall then **renders and lints the new plist
before stopping the running job** (`lak render` into a temp file, `lak lint`): a
template that will not render leaves the working service running. Only then does
it unload the existing job (`lak uninstall`) before sweeping the ports (the
other order hands the port straight back to the copy `KeepAlive` respawns), load
the new plist (`lak install`; `RunAtLoad` starts it), and end by running the
verifier.

Run it from a normal login shell; some sandboxes and agent runtimes refuse to
register a persistent job from inside their own process, and that guard is
correct. It picks the first node >= 22 among Homebrew's `node@22`, Homebrew's
`node` and `PATH`; set `VITALS_NODE=/path/to/node` to choose explicitly, and
`bash scripts/service-install.sh --print-node` to see the choice without
installing anything.

### Verify

```bash
npm run service:verify
```

It proves *serving*, not *loading*: exactly one server process matched by program
path, the store path the running process actually opened cross-checked against
the file on disk, the read port loopback-only, the ingest port LAN-facing, and
both boundaries **fired at** rather than asserted — `POST` on the read port → 405,
`GET /` on ingest → 404, unauthenticated `POST /ingest` → 401.

That last check leaves a genuine `401` row in the delivery log and bumps
*unauthorised 24h* on the page and the tile, every run. Deliberate: a boundary
nobody ever fired at is a claim, and the alternative — a verification script
issuing `DELETE`s against your health data — is worse. The script says so in its
own output, and the rows age out of the 24h counter by themselves.

### Logs

```bash
npm run service:logs                            # tail -f the daemon log
tail -n 50 ~/Library/Logs/vitals/vitals.log     # usually one line per POST
wc -c < ~/Library/Logs/vitals/vitals.err.log    # should be 0
```

Usually one line per POST, including the refused ones. Some requests leave no
line, for example a repeat of a rate-limited request (see
[Troubleshooting](#troubleshooting)) or a non-POST answered `404`, which gets
only a delivery row:

```
2026-09-19T10:38:41.995Z 401 unauthorised bytes=265 from=192.0.2.20
2026-09-19T10:38:42.011Z 200 probe bytes=265 from=192.0.2.20
2026-09-19T10:37:38.549Z 200 export export=6C7F1E22-… seq=1 final=true samples=3 stored=3 duplicates=0 rejected=0 bytes=1363
```

The credential never appears in these lines. **The error log being empty means
something** — the service was built with no permanent stderr noise precisely so
that a non-empty `vitals.err.log` is a signal rather than scenery.

### The store

```
~/Library/Application Support/vitals/vitals.db     (+ -wal, -shm)
```

Outside both git repos, deliberately and permanently: health data does not enter
anything that gets pushed. Override with `VITALS_DB` if you must, but one daemon,
one owner, one store — a second path buys you two half-series nobody can compare.

Tables: `samples` (`uuid` PK; HeartRate also unique on `content_id`), `runs` (one row per `exportId`), `batches`,
`deliveries` (the requests that reached us, including the refused ones — this is
the table that makes silence visible; some requests leave no row, see
[Troubleshooting](#troubleshooting)), `quarantine` (raw bodies we could not
read), `meta`.

`quarantine.body` holds the bytes exactly as they arrived: as text when they are
valid UTF-8, as a BLOB when they are not (gzip, UTF-16, a single broken byte).
The exception is reason `bad-sample`, which holds the refused samples as
re-encoded JSON. In rows from before the BLOBs, bytes that were not valid UTF-8
are already replaced and cannot be recovered. To write one body to a file, byte
for byte:

```bash
sqlite3 ~/Library/Application\ Support/vitals/vitals.db \
  "SELECT writefile('/tmp/body.bin', CAST(body AS BLOB)) FROM quarantine WHERE id = 1;"   # -> its size in bytes
```

Back it up **without stopping the service** — `.backup` is safe against a live
WAL database:

```bash
sqlite3 ~/Library/Application\ Support/vitals/vitals.db \
  ".backup '/tmp/vitals-$(date +%F).db'"
sqlite3 /tmp/vitals-$(date +%F).db "pragma integrity_check;"   # -> ok
```

Copying the three files with `cp` while the daemon is running is not equivalent
and can produce a torn backup. Use `.backup`.

`dbBytes` on `/healthz` and the *store* line on the tile count `.db` + `-wal` + `-shm`
together, so the number moves with WAL activity and drops after a clean restart
checkpoints the journal. That is the file footprint, not the data volume; for
data, read `samplesTotal`.

### Stop, start, restart

```bash
npm run restart                                          # kickstart -k; measured ~6s to serving again (Sept 2026)
launchctl list local.vitals.daemon                       # PID and LastExitStatus
launchctl bootout gui/$(id -u)/local.vitals.daemon       # stop (KeepAlive will NOT bring it back)
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.vitals.daemon.plist   # start again
npm run service:uninstall                                # remove the LaunchAgent, keep the data
```

`npm run service:uninstall` removes the LaunchAgent and keeps the store, the
credential and the logs. It takes no arguments: given one, it changes nothing and
exits 2.

`KeepAlive` is on, so a crash comes back by itself (measured in September 2026: `kill -9` → serving
again in ~6.7s with the delivery log intact and the WAL recovered). `bootout` is
how you stop it on purpose. `SIGTERM` is handled: both listeners close, the WAL is
checkpointed, the store is closed, exit 0. `POST /api/restart` runs the same stop
and exits 75 instead (below).

The stop waits at most `VITALS_DRAIN_CAP_SECONDS` (10) for requests in flight;
a request that finishes inside it is stored and answered, and its connection
is closed after the reply. When the cap is reached, every connection still open
is closed, one `WARNING drain cap …` line says how many, and the stop finishes
as usual — still exit 0 for a signal, 75 for a restart. An upload cut there was
never stored (its body had not arrived), and healthd sends it again after its
backoff.

This is a **login-scoped user agent**. Reboot survival has been observed once,
not tested: after a reboot on 2026-10-03 the job was serving 39 seconds after
boot, and `launchctl print` still reported `runs = 1`. One observation is not a
guarantee.

### Restart / deploy (Nyx path)

The daemon runs from this checkout, so a deploy is: pull, install only if the
lockfile moved, ask the running process to restart, and wait until `/healthz`
reports the commit you pulled. No `launchctl`, no plist.

```bash
C=<checkout>                                             # the directory the LaunchAgent runs from
before=$(git -C "$C" rev-parse HEAD)
git -C "$C" pull --ff-only
# Dependencies only when package-lock.json changed. Put the daemon's own node on
# PATH first: Node 22, 24 or 26 (better-sqlite3 is a native module built for that node):
git -C "$C" diff --quiet "$before" HEAD -- package-lock.json || (cd "$C" && npm ci)

curl -sS -X POST -H 'Content-Type: application/json' -d '{}' http://127.0.0.1:4780/api/restart
# -> {"restarting":true,"exit_code":75}

want=$(git -C "$C" rev-parse HEAD)
for i in $(seq 60); do                                   # poll /healthz until sha is the pulled HEAD
  curl -s http://127.0.0.1:4780/healthz | grep -q "\"sha\":\"$want\"" && { echo "running $want"; break; }
  sleep 2
done
```

- `409 {"error":"ingest in progress",…}` means the phone is mid-delivery: wait a
  few seconds and send it again. `{"force":true}` restarts anyway (the stop
  still lets the request in progress finish, for at most the drain cap, then
  cuts it); it is for when you know why.
- launchd relaunches at most once per `ThrottleInterval` (30 s) after the last
  launch, so a restart within 30 s of the previous one takes up to that long.
- `sha` stays `null` if the process cannot resolve its commit (no git, not a
  checkout); then confirm the restart by `startedAt` changing instead.
- `npm run restart` (`launchctl kickstart -k`) is the manual way and is not the
  Nyx path.

**The first deploy of this route needs one manual restart** (`npm run restart`):
the process running before it has no `/api/restart` to call.

### Linux (systemd)

On Linux the same `npm run service:*`, `restart` and `service:logs` commands
install and drive a **systemd user unit** instead of the LaunchAgent; there is
no `lak` on this path. `scripts/service.sh` picks the platform from `uname -s`
(Darwin → the macOS scripts above, unchanged; Linux → `scripts/linux/`).

**Why a user unit, not a system unit.** The intended Linux host is a one-user
VPS (the default in the self-host research: an Ubuntu VM driven over SSH), the
same shape as the per-user LaunchAgent on a Mac. The store and the credential
then live in that user's home, and install, restart, logs and uninstall need no
root. A user unit stops at logout and does not start at boot unless the user
*lingers*, so the installer runs `loginctl enable-linger "$USER"`; where that
needs root it stops and prints the exact `sudo loginctl enable-linger <user>`
line to run once. A system unit (`User=vitals`, `StateDirectory=/var/lib/vitals`)
is not provided. Alpine/OpenRC hosts have no systemd and are not covered.

Worked example, from a fresh checkout to the first delivery (Node 22, 24 or 26 on `PATH`):

```bash
git clone <this repository's URL> vitals-receiver && cd vitals-receiver
npm ci
npm run token:mint          # writes ~/.config/vitals/token, mode 600
npm run service:install     # renders the unit, lingers, enables + starts it, then verifies
npm run service:verify      # (a) unit active (b) ingest port listening (c) GET /healthz on 127.0.0.1
# point healthd at the ingest port with the token, press Export Now, then:
npm run deliveries          # one row per day; the first delivery shows up here
```

What it writes, and where (XDG; `VITALS_STATE_DIR`, `VITALS_DB` and
`VITALS_TOKEN_FILE` still override, as on macOS):

| what | path | mode |
|---|---|---|
| the unit | `${XDG_CONFIG_HOME:-~/.config}/systemd/user/vitals.service` | 644 |
| the credential | `${XDG_CONFIG_HOME:-~/.config}/vitals/token` | 600, directory 700 |
| the store | `${XDG_STATE_HOME:-~/.local/state}/vitals/vitals.db` | directory 700 |
| logs | journald: `journalctl --user -u vitals` (`npm run service:logs`) | — |

The unit runs node ≥ 22 by the absolute path found at install time (no `npx`)
with the tsx loader by absolute path, `WorkingDirectory=` the checkout,
`EnvironmentFile=-<checkout>/.env`, `VITALS_READ_HOST=127.0.0.1`,
`Restart=on-failure` (so the exit 75 of `POST /api/restart` comes back, and
`systemctl --user stop vitals` stays stopped) and `NoNewPrivileges=yes`.
`ProtectSystem=strict` and `PrivateTmp=yes` are left out: in a user unit they
need user namespaces, and that has not been measured on a real host yet. The
installer writes the resolved store and credential paths into the unit (the
user manager does not see a login shell's `XDG_*`), and **refuses a `.env` that
moves `VITALS_READ_HOST` off `127.0.0.1`**, because `EnvironmentFile=` would
override the unit's own line.

Install is idempotent: a second run with nothing changed leaves the unit file
byte-identical and does not enable, reload or restart anything.
`npm run service:uninstall` disables and removes the unit and keeps the store
and the credential; `bash scripts/linux/service-uninstall.sh --purge` deletes
those too. Lingering is left on (other user services may rely on it;
`loginctl disable-linger` turns it off). Uninstall works without the packages in
`node_modules`; `--purge` needs them (it reads the paths through them) and
otherwise stops before anything and prints the steps to take.

Install takes no arguments and uninstall takes none or `--purge`; anything else
stops them before anything is changed (exit 2).
`npm run service:uninstall --purge` without the `--` in the middle does not
purge: npm keeps the option for itself, and older versions then remove the
service and keep the data without a word.

```bash
npm run restart                         # systemctl --user restart vitals.service
npm run service:logs                    # journalctl --user -u vitals.service -f
systemctl --user status vitals          # state, pid, last lines
```

**Firewall.** Open the ingest port only (`4781/tcp`, e.g. `sudo ufw allow
4781/tcp` on a LAN host), or nothing at all when a reverse proxy sits in front
of ingest on the same box. **Never open the read port** (`4780`): it has no
authentication of its own, and loopback is its security.

**On a VPS.** The phone outside the LAN needs https (iOS App Transport
Security), so put Caddy in front of the ingest listener only (it terminates TLS
and proxies to `127.0.0.1:4781`; then bind ingest to loopback with
`VITALS_INGEST_HOST=127.0.0.1` in `.env`) and reach the dashboard over SSH:

```bash
ssh -L 4780:127.0.0.1:4780 <user>@<your-vps>    # then open http://127.0.0.1:4780/ locally
```

These steps are tested two ways. `tests/linux-service.test.ts` runs install →
install → verify (pass and each failing check) → uninstall → `--purge`, and
uninstall with broken packages, on any OS with stub
`systemctl`/`loginctl`/`journalctl` on `PATH`. The CI job `linux-service`
(`.github/workflows/ci.yml`) runs `npm ci`, `token:mint`, the real
`service:install` → `service:verify`, one delivery and `npm run deliveries`,
then `service:uninstall`, under real systemd on `ubuntu-latest`. Before that
uninstall it checks that an unknown argument changes nothing. It then installs
again, breaks the packages, checks that purge is refused and uninstall works,
runs `npm ci` and purges.

### Windows

**Tested in CI on GitHub's hosted Windows machine (`windows-service`): the job
installs the service, verifies it and makes one test delivery. Not yet run on a
home PC.**

On Windows the same `npm run service:*`, `restart` and `service:logs` commands
drive a **per-user scheduled task** that starts at logon. `package.json` runs
`node scripts/service.mjs <verb>`; on Windows that runs
`powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\windows\<script>.ps1`,
everywhere else `bash scripts/service.sh <verb>` exactly as above. The scripts
are written for the Windows PowerShell 5.1 that ships with Windows 10 and 11;
PowerShell 7 is not needed.

**Why Task Scheduler.** It needs no administrator rights, nothing is
downloaded, it is built into every Windows 10/11, and it has the same per-user
shape as the macOS LaunchAgent and the Linux user unit. The cost: the task runs
only while that user is logged on. It starts at logon, stops at logoff, and
does not run at boot before anyone logs on. For an always-on PC that logs its
user on automatically, that is enough; setting up auto-logon is not covered
here. To run at boot with nobody logged on, wrap the same command line in a
real Windows service instead; WinSW is the alternative named below, and it is
not built here.

| mechanism | admin needed | runs at boot | download | licence | maintenance | URL |
|---|---|---|---|---|---|---|
| Task Scheduler (**default**) | no | no: at logon of the user | none, built into Windows | part of Windows | maintained by Microsoft | https://learn.microsoft.com/en-us/powershell/module/scheduledtasks/register-scheduledtask |
| WinSW (**alternative**) | yes | yes, a real service | one `.exe`, checked against the release checksum | MIT | release v2.13.0, published 2026-11-15 | https://github.com/winsw/winsw |
| NSSM | yes | yes, a real service | one `.exe`, no published checksum | public domain | last release 2.24, from 2014; unmaintained | https://nssm.cc/ |
| node-windows | yes | yes (it wraps WinSW) | an npm package that downloads WinSW | MIT | latest `1.0.0-beta.8`, registry modified 2024-10-22 | https://registry.npmjs.org/node-windows |

Worked example, from a fresh checkout to the first delivery, in PowerShell:

```powershell
# Node 22, 24 or 26 from https://nodejs.org/en/download
git clone <this repository's URL> vitals-receiver
cd vitals-receiver
npm ci
npm run token:mint          # writes %LOCALAPPDATA%\vitals\token
```

If PowerShell says that running scripts is disabled on this system, it has
blocked `npm.ps1` (the default on Windows 10 and 11). Type `npm.cmd` instead of
`npm`; no setting has to change. There is a second reason to type `npm.cmd`: in
PowerShell, older npm versions (10.9.0 for example) drop the `--` in
`npm run <script> -- <option>`, and the option is lost.

Then, in an **administrator** PowerShell, open the ingest port to the private
network only:

```powershell
New-NetFirewallRule -DisplayName "vitals ingest" -Direction Inbound -Protocol TCP -LocalPort 4781 -Action Allow -Profile Private
```

Do this before the receiver starts for the first time. When it starts first,
Windows can show a firewall prompt; if you cancel it, Windows keeps a
block rule, and that beats the allow rule.

Then, back in the normal PowerShell, install and check the service:

```powershell
npm run service:install     # restricts the ACLs, registers + starts the task, then verifies
npm run service:verify      # (a) task running (b) ingest port listening (c) GET /healthz (d) credential ACL
```

Nothing opens the read port 4780: it has no authentication of its own, and
loopback is its security. Point healthd at `http://<pc LAN IP>:4781` with the
token (plain http works on the LAN only; anything else needs https for iOS App
Transport Security), press Export Now, and the first delivery shows up in
`npm run deliveries`. The dashboard is `http://127.0.0.1:4780` on the PC itself.

What it writes, and where (`VITALS_STATE_DIR`, `VITALS_DB` and
`VITALS_TOKEN_FILE` still override, as on macOS and Linux; with `LOCALAPPDATA`
unset the base is `<home>\AppData\Local`):

| what | path | access |
|---|---|---|
| the task | Task Scheduler, task `vitals` (`Get-ScheduledTask vitals`) | the user's own |
| the credential | `%LOCALAPPDATA%\vitals\token` | the user only |
| the store | `%LOCALAPPDATA%\vitals\vitals.db` | the user only (directory) |
| logs | `%LOCALAPPDATA%\vitals\logs\vitals.log` (`npm run service:logs`) | the user only (directory) |

Install cuts the inherited permissions so that only the running user can read
the credential and the state directory:

```powershell
icacls "$env:LOCALAPPDATA\vitals\token" /inheritance:r /grant:r "<DOMAIN\user>:(R,W)"
icacls "$env:LOCALAPPDATA\vitals" /inheritance:r /grant:r "<DOMAIN\user>:(OI)(CI)F"
```

and `npm run service:verify` fails check (d) if `icacls` lists any other
principal on the credential (Everyone, Users, Authenticated Users,
BUILTIN\Users, SYSTEM, Administrators).

The task runs `powershell.exe ... -File scripts\windows\run.ps1` with node ≥ 22
by the absolute path found at install time (no `npx`) and the tsx loader by
absolute path. `run.ps1` is a supervising loop, because Task Scheduler does not
reliably re-run an action that exits non-zero: exit 75 (`POST /api/restart`)
starts node again at once; exit 0 ends the loop; any other exit waits 10 s and
starts again, and after 5 such restarts within 10 minutes it gives up (exit 1,
the reason in the log). node reads the checkout's `.env` through `--env-file`,
but `run.ps1` sets `VITALS_READ_HOST=127.0.0.1` in the environment, which a
`.env` cannot override; install **refuses a `.env` that moves
`VITALS_READ_HOST` off `127.0.0.1`**, as on Linux.

Install is idempotent: a second run with nothing changed leaves the registered
task as it is. `npm run service:uninstall` stops and unregisters the task and
keeps the store, the credential and the log;
`npm.cmd run service:uninstall -- -Purge` deletes those too. Uninstall works
without the packages in `node_modules`; `-Purge` needs them (it reads the paths
through them) and otherwise stops before anything and prints the steps to take.
Install takes no arguments and uninstall takes none or `-Purge`; anything else
stops them before anything is changed (exit 2).

```powershell
npm run restart                         # POST /api/restart, waits for a new startedAt
npm run service:logs                    # Get-Content -Wait on the log file
Get-ScheduledTask vitals                # state
```

These steps are tested two ways. `tests/windows-service.test.ts` runs on any
OS with no PowerShell: the dispatcher per platform, the `.ps1` files against
the PowerShell 5.1 subset (encoding, no PowerShell 7-only syntax, every cmdlet
on an allow-list), `run.ps1`'s restart policy through its mirror
`scripts/windows/policy.ts`, the loopback rule, the paths and the order of the
steps in uninstall. The CI job `windows-service` (`.github/workflows/ci.yml`) runs
`npm ci`, the suite, `token:mint`, the real `service:install` →
`service:verify`, one delivery and `npm run deliveries`, then
`service:uninstall`, on `windows-latest`. Before that uninstall it checks that
an unknown argument changes nothing. It then installs again, breaks the
packages, checks that purge is refused and uninstall works, and runs `npm ci`.
It checks both once more with a package that does not load and with a refused
`.env`, and purges.

### Running it in the foreground

```bash
export PATH=/opt/homebrew/opt/node@22/bin:$PATH   # Node 22, 24 or 26 is required
npm start        # or: npm run dev   (watch mode)
npm test
npm run typecheck
```

Stop the LaunchAgent first, or pick other ports — two copies fighting over one
port reads like "vitals is broken" rather than "there are two of you". `npm start`
prints `.env not found. Continuing without it.` when there is no `.env`; that is
the loader, not a problem. The daemon does not carry that flag at all.

### Configuration

Every value has a working default; `.env` (for `npm start`) and the plist's
`EnvironmentVariables` (for the daemon) exist to override, not to be required.
See `.env.example`. A mistyped port fails at startup on purpose — a silent
non-delivery later is the exact failure this project exists to make visible.

| variable | default |
|---|---|
| `VITALS_STATE_DIR` | `~/Library/Application Support/vitals` (Linux: `~/.local/state/vitals`, token in `~/.config/vitals`; see [Linux (systemd)](#linux-systemd)) |
| `VITALS_DB` | `<state dir>/vitals.db` |
| `VITALS_TOKEN_FILE` | `<state dir>/token` |
| `VITALS_TOKEN_HEADER` | `x-vitals-token` |
| `VITALS_INGEST_HOST` / `_PORT` | `0.0.0.0` / `4781` |
| `VITALS_READ_HOST` / `_PORT` | `127.0.0.1` / `4780` |
| `VITALS_MAX_BODY_BYTES` | `2000000` |
| `VITALS_TRUNCATED_AFTER_MINUTES` | `60` |
| `VITALS_GOAL_MOVE_KCAL` | `600` — the Move ring's goal |
| `VITALS_GOAL_EXERCISE_MIN` | `30` — the Exercise ring's goal |
| `VITALS_GOAL_STAND_HOURS` | `12` — the Stand ring's goal |
| `VITALS_THIRD_RING` | `stand` — or `sleep`, or `off` |
| `VITALS_SOURCE_PRIORITY` | empty — comma-separated source-id prefixes; empty means highest total per day wins |
| `VITALS_SOURCE_NAMES` | empty — `prefix=Friendly Name`, comma separated |
| `VITALS_AUTO_REFRESH_SECONDS` | `300` — `0` switches the meta refresh off |
| `VITALS_DRAIN_CAP_SECONDS` | `10` — the longest a stop waits for requests in flight |
| `VITALS_RATE_WINDOW_SECONDS` | `60` — window for the per-address and per-credential limits |
| `VITALS_RATE_IP_MAX` | `1200` — requests per window from one address; `0` or `off` switches it off |
| `VITALS_RATE_TOKEN_MAX` | `1200` — requests per window carrying the credential; `0` or `off` switches it off |
| `VITALS_RATE_AUTH_FAIL_MAX` | `10` — `401`s per address per auth window; `0` or `off` switches it off |
| `VITALS_RATE_AUTH_FAIL_WINDOW_SECONDS` | `600` |
| `VITALS_RATE_MAX_KEYS` | `10000` — entries per limiter map |
| `VITALS_TRUST_PROXY` | `off` — or `loopback`, or a comma list of proxy IPs whose `X-Forwarded-For` is believed |

### Rate limits

The ingest listener counts requests in fixed windows, in memory (a restart
resets them), and answers `429` with `Retry-After: <seconds to the window's end>`
once a limit is spent. The check runs before the body is read and before the
credential is checked, on every method and path.

| limit | counts | default |
|---|---|---|
| per address | every request from one client address; IPv6 per `/64`, `::ffff:a.b.c.d` as `a.b.c.d` | `VITALS_RATE_IP_MAX=1200` per `VITALS_RATE_WINDOW_SECONDS=60` |
| per credential | every request carrying the valid credential, from any address together | `VITALS_RATE_TOKEN_MAX=1200` per 60 s |
| failed-auth budget | only `401` answers to one address; once spent, **everything** from that address is `429` until its window ends | `VITALS_RATE_AUTH_FAIL_MAX=10` per `VITALS_RATE_AUTH_FAIL_WINDOW_SECONDS=600` |

Any of the three maxima set to `0` or `off` switches that limit off; any other
non-number fails at startup.

**Why these numbers.** 1200 per 60 s is 20 requests a second, sustained. The
busiest minute one live store has seen was 45 deliveries and the busiest second
12, so the default sits 26 times above the real peak minute and above the peak
second held for a whole minute. A 1000-batch backfill is about 1000 MB of
uploads; a phone cannot push that inside one window.

**What a `429` means for the phone.** healthd treats `429` as retryable and
honours `Retry-After`, as seconds or an HTTP date, clamped to an hour
(`RetryDisposition.swift`, `DeliveryTransport.swift`). The batch stays in its
outbox and is sent again: a `429` delays data, a `401` destroys it. That is why
the failed-auth budget answers `429`, not `401`: after ten wrong-credential
attempts from one address, a phone with a stale header sees `429` (and keeps
retrying) instead of another `401` (and dropping the batch). Fix the header and
its next retry after the window gets through.

**The credential is never stored.** The per-credential counter is keyed by the
SHA-256 of the presented value, and its log line and row name it as
`token=<first 8 hex of that hash>`.

**A flood costs one row.** However many requests one limit refuses in a window,
it writes one delivery row (outcome `rate-limited`, note `rate-limited
<ip|token|auth> ×1 first ...`) and at most two log lines: the first refusal,
and a `×N` total when the window rolls over. Each limiter map holds at most
`VITALS_RATE_MAX_KEYS` entries, oldest dropped first.

**Behind a reverse proxy.** By default (`VITALS_TRUST_PROXY=off`) the client
address is the socket peer and `X-Forwarded-For` is ignored, because anyone can
send that header. If a proxy on this machine fronts the ingest port, every
client looks like `127.0.0.1` and shares one bucket: set `loopback` (or the
proxy's own addresses) so the forwarded address counts instead, and only for
requests that really come from that proxy.

### Silence check

The receiver cannot complain about an export that never came. When iOS stops
granting healthd background wakes, or the phone leaves the network, everything
here stays green and simply stops changing. `npm run -s silence:check` asks
from the outside: it reads `lastExportAt` from `/healthz` and prints **one line
only when something is wrong**, nothing at all otherwise.

| state | stdout |
|---|---|
| last export within the threshold (exactly the threshold counts) | nothing |
| older than the threshold | `vitals: no healthd export for 30 h (last at …, threshold 24 h)` |
| no export ever | `vitals: no healthd export has ever arrived` |
| unreachable, non-200, or a body it cannot read | `vitals: the receiver … is down (ECONNREFUSED); …` |
| the check itself throws | `vitals: silence check failed (…)` |

`VITALS_URL` (default `http://127.0.0.1:4780`) and `VITALS_SILENCE_HOURS`
(default `24`; anything that is not a positive number falls back to 24 with a
warning on stderr, never stdout). Only a loopback host is ever named in the
line, so a LAN address does not end up in a notification.

It is built for a scheduler that forwards stdout and stays quiet on empty
output. Run it hourly; pass `-s` so npm's own banner does not count as output:

```bash
# crontab -e
0 * * * * cd /path/to/vitals && PATH=/path/to/node/bin:$PATH npm run -s silence:check | /path/to/your-notifier
```

or a launchd agent with `StartCalendarInterval` (`Minute` = 0) whose
`ProgramArguments` are `/path/to/node/bin/npm run -s silence:check`, with
`WorkingDirectory` set to the checkout and stdout piped to whatever delivers it.

**The exit code is always 0**, even when the receiver is down. Every outcome is a
report, and the report is the line on stdout; a non-zero exit tells a scheduler
the *job* broke, and many of them then drop, retry or reformat its output —
exactly when the line matters most.

### Deliveries per day

How often did healthd actually reach the receiver? `npm run -s deliveries`
prints one row per local calendar day, from the day of the first delivery to
today, **zero days included** — a missing tap shows up as a `0` row, not as a
missing line.

```bash
npm run -s deliveries                       # whole history
npm run -s deliveries -- --since 2026-10-01 # from that local date to today
```

```
timezone Europe/Warsaw
date        deliveries  first     last      longest_gap
2026-10-01  3           08:00:00  10:15:30  1:15
2026-10-02  0           -         -         -
total 3
```

| column | meaning |
|---|---|
| `date` | local calendar date, in the timezone named on the first line (the process's; set `TZ` to change it) |
| `deliveries` | requests recorded in the `deliveries` table that day, any status |
| `first`, `last` | local time of the first and last delivery; `-` on a zero day |
| `longest_gap` | longest gap between two consecutive deliveries inside that day, `h:mm`, minutes floored; `-` with fewer than two |

The last line is `total N`, the sum of the column. An empty table prints
`no deliveries`. A `--since` that is not a real `YYYY-MM-DD` date, or any other
argument, is one line on stderr and exit 2; a missing store is one line on
stderr and exit 1, and nothing is created at that path.

It is **read-only**: the store is opened with `readonly: true` and must already
exist, and the only query reads `received_at` from `deliveries` — no sample
table, **no health value** ever reaches the output. It uses the same store path
as the daemon (`VITALS_DB`, else `VITALS_STATE_DIR/vitals.db`), and is safe to run
while the daemon is up.

---

## The dashboard

![The vitals dashboard, seeded with demo data](docs/dashboard.png)

Two pages, because they answer two different questions and cramming a delivery
log under a set of activity rings ruins both.

`/` is the **fitness page** — today's Move / Exercise / Stand rings, a
Monday-first week strip, and a card per metric that has data. `/pipe` is the
**ops page** — the delivery log, the export runs, per-type freshness, the
quarantine. The pill in the top right of `/` is the bridge: it states the pipe's
status in one phrase, it is a link to `/pipe`, and it quotes `/pipe`'s own
verdict rather than forming a second opinion.

Server-rendered HTML and hand-rolled SVG. No JavaScript, no webfont, nothing
fetched but the page's own same-origin stylesheet:
`default-src 'none'; style-src 'self'`, and an offline receiver stays offline.
Dark first, light through `prefers-color-scheme`, legible at 390 px.

### See it without an iPhone

```bash
npm run demo                      # seeds a synthetic store and serves it on :4790
npm run demo -- --groups=sleep    # one metric group only
npm run demo -- --groups=         # nothing at all: the empty state
npm run demo -- --groups=all      # every group healthd can export
```

The demo store is generated from a fixed seed into the system temp directory
and rebuilt on every run; it never touches the real store, and no real data
appears anywhere in this repo. The screenshot above is demo data.

It deliberately is not a happy path. The seed ships two devices that record the
same walk, a metric group that is switched off, and a today that is only half
over — because those are the three states the page exists to render honestly.

### The honesty contract

A prettier page must not be able to lie about whether data is arriving. That is
what these states are for, and they are the interesting engineering here — more
so than the gradients.

| state | what you see |
|---|---|
| **Empty store** | The setup steps, not a grid of zeroes. |
| **Type absent** | A **ghost ring** — a dashed track, no fill, the goal still named — and a line saying which healthd groups are switched off. Nothing is hidden and nothing is faked. |
| **Type present, nothing qualifying** | Sleep whose only rows are `inBed` reads *"Time in bed"* with its own caption, not an empty sleep chart and not `inBed` promoted to sleep. |
| **Two sources, one body** | The higher source wins the day; the other is named on the card — *"iPhone also recorded 6 580 steps today; showing the higher source rather than the sum."* |
| **Partial today** | Today's bar is hatched and today is excluded from every average. An example that lies before lunch is worthless. |
| **Stale type** | An amber dot on the card and the date of its last reading, on the same cadence rule `/pipe` uses. |
| **Stale pipe** | An amber pill and a banner naming the day the numbers are actually from. The rings still render, because the last known day is still true. |
| **One source** | None of the above machinery is visible. It appears only when there is something to disclose. |

### Two devices, one walk

Cumulative quantities — steps, distance, flights, active and resting energy,
exercise and stand minutes — are **never summed across sources**. A phone in a
pocket and a watch on a wrist both count the same walk, and adding them is not a
total, it is a double count. Measured on a real store before this was fixed: a
9 245-step day was rendered as 15 825.

Per local day, per type, the source with the highest total wins the day, ties
broken on the lowest source id. The losers are kept and shown, never discarded.
Highest-per-day rather than a fixed device, because a wrist tracker beats a
pocket phone on the days you left the phone behind and the phone beats a watch
you forgot to charge — picking per day follows whichever device was actually on
the body. Set `VITALS_SOURCE_PRIORITY` if you would rather name the winner
yourself.

Instantaneous readings — heart rate — do aggregate across sources, because
min / mean / max over two devices is a legitimate question.

---

## The status tile, and what its colours are telling you

The author's portal shows vitals as a tile: LAN port `7778`, upstream
`127.0.0.1:4780`, basic auth, GET allowlist, reading `/healthz`. The levels
below are the rule any monitor reading `/healthz` should apply.

`ok: true` proves only that the process is alive — and a receiver running
perfectly while hearing nothing is exactly the failure this project was built
against. So the tile is not satisfied by it:

| level | condition | what it is telling you |
|---|---|---|
| **down** | unreachable, or `dbWritable === false` | Deliveries are failing **right now** — not yet lost, but on a clock. A batch that gets no answer, or the `500` a non-writable store produces, stays queued on the phone and is retried with backoff; pending work older than seven days is dropped for good. Act on this first; everything else can wait. |
| **warn** | nothing delivered in over 36h | With healthd's *Automatic export* off, most likely nobody opened the app — see below. Read it together with the `N refused 24h` on the delivery line: `NOTHING EVER · 3 refused 24h` is a phone with the wrong credential, a different problem from a phone nobody opened. A request answered `500` does not count as a delivery either, so a receiver that only fails turns amber too. |
| **warn** | a run truncated in the last 7 days | An export stopped before its final batch. The partial was kept; it wants re-running from the phone. |
| **ok** | otherwise | Something arrived in the last 36h and no run is hanging. |

**The 36h threshold was set while every export was a manual tap.** healthd now
has an unattended path: an opt-in *Automatic export* toggle that books a
background refresh through `BGTaskScheduler`, each wake asking for the next no
sooner than an hour later, with iOS deciding when it actually runs. With the
toggle off nothing has changed, and amber usually means "nobody exported since
the day before yesterday", not "the receiver is broken". With it on, 36 hours
of silence is a long run of missed wakes. This document used to say the
threshold should be re-tightened — rather than relaxed — on the day healthd
shipped background export; that condition is now met in healthd's code, the
number has not moved, and the call is open (see Open decisions). It lives in
two places: `NO_DELIVERY_WARN_HOURS` in `src/dashboard.ts` (the `/pipe`
verdict and the pill on `/`) and the portal's own tile rule.

---

## What the numbers do and do not mean

Three honesty notes. They are on the page, next to the numbers they qualify; they
are repeated here because a number quoted from memory, three months later, will
have lost its caveat.

**`samples 24h` counts arrivals, not sample time.** It is computed on
`received_at`. Export six months of March today and all of it lands in today's
number. It answers "did the pipe move", which is the question this project
exists for — it is not a measure of your last day of activity.

**Totals are a floor with duplicates, not a ledger.** Apple Health *coalesces*
historic samples, so a sum over a span can count the same underlying activity
twice, and `schemaVersion 1` carries **no deletions** — a sample deleted on the
phone stays here forever. The honest reading of everything in the store is
*append-only, first-stored-wins per `uuid`, with HeartRate collapsed by `content_id`*. Do not build anything that needs an exact
total on top of v1.

**healthd's background export is opt-in, and iOS decides when it runs.**
healthd registers one `BGAppRefreshTask` behind its *Automatic export* toggle;
each wake books the next one no sooner than an hour later, and that is a floor,
never a schedule. There is still no `HKObserverQuery` and no
`enableBackgroundDelivery` in its Swift sources: nothing wakes it because Health
changed. With the toggle off, **every export is a manual action on the phone.**
Nothing in this repo assumes a schedule and nothing here pulls, so a quiet
dashboard three months from now is a phone that stopped exporting — Automatic
export off and nobody opened the app, or iOS no longer granting wakes — far
more often than a receiver that broke. `npm run -s silence:check` is the
outside view on both; healthd's own delivery log is the inside one.

---

## MCP

`src/mcp-stdio.ts` is a read-only [Model Context Protocol](https://modelcontextprotocol.io)
server over stdio: an agent client (Claude Code, a desktop MCP client) can ask
the store questions without a browser and without a second copy of the data.

**Placement: stdio, spawned by the client.** The client starts the process and
talks newline-delimited JSON-RPC 2.0 on its stdin and stdout. There is **no
listener and no port**: nothing in the daemon changes, nothing needs a restart,
and the process lives exactly as long as the client's session. It opens the
store itself: `--db <path>`, else `VITALS_DB`, else the same default location
the daemon uses. stdout carries protocol messages only; log lines go to stderr;
closing stdin ends it with exit 0. Protocol revisions answered: `2025-11-25`
(default), `2025-06-18`, `2025-03-26`.

**No auth, because stdio.** The MCP specification says a stdio server SHOULD NOT
follow its authorization section. The exposure is the **same user**: whoever can
spawn this process can already read the store file directly, so a credential
here would protect nothing. It never reads the ingest credential and opens no
socket. Do not put it behind a network bridge without adding real auth first.

**Tools.** Four, every one annotated `readOnlyHint: true`:

| tool | answers | caps |
| --- | --- | --- |
| `query_metric` | one of the 22 quantity types over a range: `raw` samples, `hour` or `day` buckets. Cumulative types resolve each day to **one** source, losers listed (the double-count rule above); per hour they stay per source. Mean types aggregate across sources (`n`, `min`, `mean`, `max`). Units as stored, plus `display_unit` and `scale` from the catalog. | `raw`/`hour` span ≤ 31 days, `day` ≤ 366; `limit` 1–500 (default 200) |
| `query_sleep` | per night, filed under the local day of waking: asleep hours (core, deep, REM, unspecified), with in bed and awake listed apart and never counted as sleep. Several sleep sources on one night are added, and `sources` names them. | span ≤ 92 days |
| `list_workouts` | workouts in a range, oldest first, optionally one activity (name or numeric type) | span ≤ 366 days; `limit` 1–200 (default 50) |
| `list_metrics` | all 24 catalog types with sample count and first/last sample time; absent types listed with `n: 0`, so *not exported* is a reading | 24 rows |

Time arguments are RFC 3339 date-times **with an offset** (`Z` or `+hh:mm`), or a
bare `YYYY-MM-DD` meaning the receiver-local calendar day (as an end, that whole
day is included). A date-time without an offset is refused, never guessed. Spans
get one hour of slack for a DST change. Every result carries `start`/`end` in
UTC and `timezone`, the IANA zone the day and hour buckets were cut in (the
receiver process's own), and comes back as `structuredContent` plus the same
JSON in one text block. Every serialized result is at most **50,000
characters**; past a `limit` or that size the result says `truncated: true` and
gives `next_start`, so the next page is the same call with `start = next_start`.
A bad argument is a tool result with `isError: true` whose text names the
argument (and the cap, when it is one).

**Read-only, in layers** (all in `tests/mcp.test.ts`):

1. The connection is opened read-only by SQLite (`readonly: true,
   fileMustExist: true`), so a missing store is an error, never a new file. It
   never goes through the daemon's open path, which migrates on open. Tests:
   *an INSERT through the tool handle throws*; *a missing store is an error, and
   the file is not created*.
2. Startup prepares every statement once and refuses to serve unless each one
   reports `stmt.readonly === true` and the handle itself is read-only. Test:
   *startup refuses a writable handle and any statement that could write*.
3. Nothing that writes is in scope: the MCP sources import the catalog, the day
   helpers and the source resolver, never the store object, the listeners or the
   credential. Test: *the MCP sources import no writer, listener or credential
   module and never name them*.
4. Proof by firing at it: all four tools called through the spawned process, and
   the store's `samples`, `deliveries`, `meta` row counts, `user_version` and the
   file's sha256 are unchanged. It is also served while a writer holds the store
   open in WAL mode, and with every writer closed.

**Connecting a client.** Paths are placeholders; `--db` can be left out for the
default location.

```bash
claude mcp add --transport stdio vitals -- \
  /path/to/vitals/node_modules/.bin/tsx /path/to/vitals/src/mcp-stdio.ts --db /path/to/vitals.db
```

```json
{
  "mcpServers": {
    "vitals": {
      "command": "/path/to/vitals/node_modules/.bin/tsx",
      "args": ["/path/to/vitals/src/mcp-stdio.ts", "--db", "/path/to/vitals.db"]
    }
  }
}
```

The `node` on the PATH the client spawns with has to be Node 22, 24 or 26, and
the same major version that ran `npm ci` (tsx starts through `env node`, and
`better-sqlite3` does not load under another one). Launching through npm works
only silenced, `npm run -s mcp -- --db <path>`: without `-s` npm prints its
banner onto stdout and the client reads it as a broken message.

A read-only open of a WAL store still creates `<db>-shm` and `<db>-wal` beside
the database, so the MCP client's user needs write permission on the store's
**directory**. It never needs write permission on the database file itself.

---

## Open decisions — the owner's, not this repo's

Named here as open rather than quietly defaulted:

- **Retention. Nothing is ever deleted in v1.** `samples` grow forever,
  `deliveries` too, usually by one row per request (including every
  `service:verify` run), `quarantine` one body per incident at up to 2 MB each.
  That is a deliberate v1 choice — deleting health data is not a decision code
  should make on its own — and it is unbounded growth. Recommendation when a policy is
  wanted: samples forever, `deliveries` pruned past 90 days, `quarantine` past 30
  with bodies capped at 256 KB.
- **Rate limiting: shipped — see [Rate limits](#rate-limits).** What stays open
  is edge limiting (a proxy or CDN in front of the ingest port). The `429` after
  a spent failed-auth budget replaces the old "after authentication, never to an
  authenticated batch" rule: healthd retries a `429`, so no batch is lost.
- **The 36h warn threshold, now that healthd can export unattended.** Set
  when every export was a manual tap (see *The status tile*). The condition
  this document named for revisiting it — healthd shipping background export —
  is met in healthd's code; the number has not moved. Where it belongs depends
  on whether Automatic export is on, and that is the owner's call.
- **The truncation clock against healthd's retries.** A run counts as
  truncated after `VITALS_TRUNCATED_AFTER_MINUTES` (60) of quiet, while healthd
  retries a failed batch on a 15-minute-to-one-hour backoff for up to seven
  days. A run waiting on a retry is therefore shown truncated, and keeps the
  page amber, until the retry lands and completes it. Whether 60 minutes is
  still the right line is open.
- **Using a `5xx` on purpose.** healthd retries any `5xx`, so a `503` is now a
  way to say *not now* without losing the batch — for example while the store
  will not take writes. vitals does not do this today: a store failure on the
  ingest path is an unplanned `500`. Whether it should is open; rule 1 — keep
  anything we can persist and answer `200` — is not.
- **Plain HTTP on the LAN, with a replayable header.** The credential is a static
  bearer token over cleartext HTTP: anyone already on this network who can watch
  the traffic can read it and replay it, and health data crosses that network in
  clear. Accepted for v1 because the endpoint is LAN-only, write-only, and behind
  the same trust boundary as the other services on a home LAN.
  **Reversal condition:** the day this needs to work off the LAN, or the network
  gains devices its owner does not control, ingest moves behind https that ends
  on the receiver's own box: Caddy with an automatic certificate on an
  `sslip.io`/`nip.io` name (**Recommended**), or Tailscale Funnel. The ingest
  listener then binds `127.0.0.1` (`VITALS_INGEST_HOST=127.0.0.1`) behind that
  local TLS front. Tailscale alone does not do it: iOS refuses plain http to a
  tailnet address in `100.64.0.0/10`. A third-party front (Cloudflare Tunnel, a
  mikr.us subdomain, ngrok) is only a warned convenience option, because that
  provider sees the health data and the token in clear.

---

## Troubleshooting

**The tile is green but nothing is arriving.**
Green means *something* was delivered in the last 36h — and a connectivity probe
counts. Check `samples 24h` and *last delivery* rather than the colour: a probe
with `samples 24h = 0` is a phone that tested the connection and never exported.
Confirm with the delivery log: `outcome=probe` rows, no `outcome=export` rows.
The fix is on the phone, not here.

```bash
curl -s http://127.0.0.1:4780/healthz
tail -n 20 ~/Library/Logs/vitals/vitals.log
```

**The phone reports a failure.**
Work outwards. Is the service serving at all —

```bash
npm run service:verify
```

— and is the endpoint reachable from the network the phone is on?

```bash
curl -s -o /dev/null -w '%{http_code}\n' -X POST \
  http://<bonjour-name>:4781/ingest -d '{}'                 # expect 401
```

`401` here is the **healthy** answer: it proves the listener is reachable and
refusing an unauthenticated request. Connection refused or a timeout means
something else: the daemon is down, the phone is on another network (or on
cellular), or the Mac is asleep. Then check the delivery log. If there is a row
for the phone's attempt, its status tells you what happened: [the response
contract](#the-response-contract) lists them all. `499` is never sent: it marks
an upload that was cut off, and the phone got no response.

**No row usually means the request never arrived**, which makes it a network or
an address problem, not a vitals problem. But some requests reach us and still
leave no row, for example:

- An upload cut because vitals stopped and reached the drain cap. The service
  log then has a `WARNING drain cap` line, and healthd sends the batch again.
- A repeat of a rate-limited request inside the same window. Only the first
  request that a limit refuses in a window gets a row (see
  [Rate limits](#rate-limits)).
- A request whose headers break off, are malformed or are too large. Node ends
  it before our code runs, so the sender gets a bare `4xx` or no answer.
- A request that arrives while the delivery log cannot be written. The sender
  gets a `500`.

**401s in the delivery log.**
The header value on the phone does not match the file. Some of them are yours:
every `npm run service:verify` leaves one from `127.0.0.1`. Ones from the phone's
address are real. Re-read the file and re-type it in healthd, exactly, with no
trailing space:

```bash
cat "$HOME/Library/Application Support/vitals/token"
```

Check the header *name* too — it must be `x-vitals-token` unless
`VITALS_TOKEN_HEADER` was changed. And remember what a 401 costs: healthd does not
retry a 401, so every refused batch is gone. Re-export after fixing it.


**A 2023 island appears in the dashboard.**
As measured on the live store during the receiver fix, the historical island was
1,000 `HKQuantityTypeIdentifierStepCount` rows with `start_at` in 2023. That is
not a receiver bug: vitals stores the sample timestamps it is sent, and no code
path manufactures historical step samples. Treat it as a healthd export-window or
Apple Health history artifact. No automatic deletion belongs here; if it is
unwanted, fix the export window on the sender or make a deliberate retention
policy decision.

**A run never got its final batch.**
That is a truncated run: a batch failed — app backgrounded, phone locked,
network dropped, a timeout, or a non-2xx from us — after some batches landed.
The partial is kept deliberately; nothing is deleted. If the failure is one
healthd retries (no answer, `408`/`425`/`429`, any `5xx`), the same batch may
still arrive under the same `exportId` for up to seven days, and the run
completes by itself when it does. Otherwise — a 4xx, or seven days gone —
re-run the export from the phone over a window covering the gap; the
re-delivered samples deduplicate on `uuid` (and HeartRate by `content_id`) and
the totals do not double. A truncated run keeps the page and the tile amber for
7 days after it, which is the point: it is a prompt to look, not an error to
dismiss.

---

## Layout

```
src/config.ts      environment -> Config, fails fast on nonsense
src/envelope.ts    zod schemas for schemaVersion 1; loose objects, `kind` discriminates
src/db.ts          SQLite open + migrations (WAL)
src/token.ts       the credential: file source re-read on mtime change, constant-time compare, minting
src/store.ts       sample insert/dedupe, runs/batches bookkeeping, delivery log, quarantine, health()
src/ingest.ts      the LAN listener and the whole status-code contract above
src/read.ts        the loopback listener: GET/HEAD only, plus POST /api/restart
src/restart.ts     POST /api/restart: the guard, the in-flight ingest count, exit 75
src/stop.ts        the one stop path, drain capped: signals exit 0, the restart exits 75
src/dashboard.ts   the /pipe read model (every statement a SELECT)
src/fitness.ts     the / read model: rings, week, cards, per-type quality states
src/sources.ts     which device's number is the day's number (the double-count fix)
src/render.ts      the /pipe page: HTML + CSS + hand-rolled inline SVG sparklines
src/render-fitness.ts  the / page: rings, bars, ranges, and the stylesheet
src/server.ts      wiring, both listen() calls, signal handling, the running sha
src/mcp-tools.ts   the four MCP tools, their caps, the read-only handle and its startup checks
src/mcp-stdio.ts   the MCP entry: newline-delimited JSON-RPC over stdio, no listener (`npm run -s mcp`)
scripts/           token minting, LaunchAgent template, install/uninstall/verify, demo seeding, silence check, deliveries report
scripts/service.mjs the npm service verbs: Windows -> scripts/windows/, everything else -> scripts/service.sh
scripts/service.sh the npm service verbs, switched on `uname -s` (Darwin: the scripts above; Linux: scripts/linux/)
scripts/linux/     the systemd user unit template and its install/uninstall/verify/restart/logs scripts
scripts/windows/   the scheduled task: install/uninstall/verify/restart/logs, run.ps1's restart loop, paths
docs/payload.md    the healthd payload contract, schemaVersion 1, vendored
tests/fixtures/    healthd's pinned probe bytes and its worked example, verbatim
```

Tests are `node --test` over `tsx`; they need Node 22, 24 or 26 on PATH and
ignore the checkout's `.env`. The golden fixtures are the two payloads pinned in
the vendored `docs/payload.md` and are checked against it byte for byte on every
run. To check them against a newer healthd contract, set
`VITALS_HEALTHD_PAYLOAD_DOC` to that copy — if healthd changes its wire format,
those fail first and on purpose.

Stack: Node 22, 24 or 26; TypeScript strict, ESM, Fastify 5, `better-sqlite3`,
`zod`. Single-user, single-device, and not meant to be any of the other things.

MIT licensed — see [`LICENSE`](LICENSE).
