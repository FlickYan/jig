# jig as a service

jig runs one task in a terminal; `server/` runs many, for many tenants, behind an HTTP API. It has three
parts: the control plane (the task service: the API, the store, the scheduler), the execution plane (the
runners, which start jig headless for each task in a workspace of its own) and the model gateway, which
holds the real provider keys, so a task's jig gets only a token. The work goes in three phases: in Phase 1,
the event protocol, the gateway, the task service with its queue and fair scheduler, and Docker and
Kubernetes runners; in Phase 2, jig as a library, approvals over the API, state off the machine and warm
pools; in Phase 3, several regions, provider failover, quotas and billing, and observability.

The server code is TypeScript that Node runs directly, as `src/` is, with no dependencies beyond Node's own
modules, and it isn't part of the npm package.

## The task service

`server/api.ts` is the API, `server/store.ts` the state (tenants, tasks and their events: in SQLite through
`node:sqlite`, in WAL mode, the schema moved on by `PRAGMA user_version`, or in Postgres, below),
`server/scheduler.ts` starts
queued tasks, and `server/runner.ts` is what a runner keeps to: `start(task, tenant)` gives a handle with
the run's events, `wait()` and `cancel()`. The local runner, `server/runners/local.ts`, runs jig as a
process on the same machine; the Docker and Kubernetes runners (below) run each task in a container of its
own, which is what keeps tenants apart best: jig's sandbox keeps a local task's commands out of the
database's files, the config's folder and the other tasks' folders, and on Linux gives each a `/tmp` and
`/run` of its own (below), but they share the machine's kernel, its other Unix sockets and whatever else
the service's user can read.

Run it with a config file and the secret it shares with the gateway:

```bash
JIG_GATEWAY_SECRET=$(cat gateway-secret) node server/api.ts --config service.json
```

Keep the config in a folder of its own, with the service's other secrets (`gateway-secret` here): the
local runner hides that whole folder from its tasks' commands.

```json
{
  "port": 8080,
  "database": "data/jig.db",
  "dataDir": "data",
  "concurrency": 8,
  "model": "deepseek-flash",
  "gatewayBaseUrl": "http://127.0.0.1:8081/anthropic",
  "gitHosts": ["github.com"],
  "tenants": [
    { "id": "acme", "keys": ["<sha256 of acme's API key, in hex>"], "concurrency": 2, "maxSteps": 50, "timeLimit": 1800, "budgetUsd": 5 }
  ]
}
```

Paths are relative to the config file, and the database's folder is made if it isn't there. `host` defaults
to 127.0.0.1, `concurrency` (tasks at once, across tenants) to 4; a tenant's `concurrency` to 2, `maxSteps`
to 50, `timeLimit` to 1800 seconds, `budgetUsd` (the most one task may spend, which the gateway holds it to)
to none and `maxQueued` (its tasks that may wait at once) to 1000. The config holds only the SHA-256 of each
key: `printf %s "$KEY" | sha256sum` gives it. A tenant taken out of the config is shut out at the next
start: its keys stop working, and its queued tasks are cancelled. Also: `graceSeconds` (30), `jig` (the
program and first arguments that start jig: this checkout's `src/cli.ts` by default), `gitProtocols`
(`["https"]`), `gitHosts` (the hosts a `workspace.git` may be on: any, without it; another is a 400; below),
`local.hiddenPaths` (absolute paths the local runner's tasks' commands can't read either, below),
`local.allowUnsandboxed` (false: whether the local runner may run with no sandbox, below),
`maxBodyBytes` (1 MiB) and `heartbeatSeconds` (15), and `runner`: `local` (the default),
`docker` or `kubernetes`, with its settings in a `docker` or `kubernetes` block. `maxEvents` (10,000) is
the most of a task's events that are stored, and `maxEventBytes` (64 MiB) the most bytes of them, as JSON:
past either they are dropped, but for the run's last event if it is an `end` (jig writes its own last),
with one `notice` event in place of the first dropped, and the run goes on. An `end` counts toward both
like any event. Both bound what one task stores, so its commands (which on Docker and Kubernetes can write
its events, `end`s too, in lines of up to 1 MiB) can't fill the database with one task. What tasks store
over time is bounded only with `retentionDays` (unset: everything is kept): the days after a task ends that
its content is deleted, as `DELETE /v1/tasks/:id` deletes it (Deleting a task, and retention, below). A
number over 0, up to 36,500, fractions allowed; one setting for every tenant; queued and running tasks are
never touched, and a row per task and the usage ledger stay. Take a backup before first setting it, as
the first sweep deletes the content of every task older than that. A misspelt field in the config is
silently ignored, so check the log for the sweep's `purged` line, or the metric. `maxResultBytes` (64 KiB)
is the most of a run's last text that is kept as the task's `result` (below); setting it over 1 MiB does
nothing more, as a longer line of events is never read.
`keepTaskDirs` (false) keeps each task's folder after it ends, which is otherwise removed.
`maxTaskDiskBytes` (4294967296, 4 GiB; 0 for none) is the most a task's folder may take on `dataDir`'s
disk before its run is stopped (the disk cap, below). It is the local and docker runners': with `runner`
`kubernetes` it is refused, as a pod's `ephemeral-storage` limit does that there. It is on by default, so
a deployment whose tasks need more than 4 GiB each must raise it. A config the
service can't run with (`concurrency` 0, a key's hash given to two tenants, a field of the wrong type, a
runner without its `image` or `network`, a time past what a timer can wait: `graceSeconds` and
`leaseSeconds` over 86,400, `heartbeatSeconds` and `kubernetes.terminationGraceSeconds` over 3,600, a
tenant's `timeLimit` or `approvalTimeout` over 2,000,000) is refused at the start, with the field and
what is wrong with it, before the database is changed. The listeners are up before any queued task starts,
so a port that is taken stops the start with nothing run. The config's paths are `database`, `dataDir` and
those of `jig`'s entries that start with `./` or `../` (a program's name, or an absolute path, is used as
it is). A tenant's `concurrency` 0 holds its tasks queued.

### The API

Every request but `GET /healthz` and `GET /readyz` takes a tenant's key, `Authorization: Bearer <key>` (401
without one). A tenant sees only its own tasks: another's is a 404, as one that doesn't exist is.

`GET /healthz` says only that the process is up: always 200, `{"ok": true, "region"}`. `GET /readyz` says
whether to send it requests: 200 `{"ok": true, "region"}` once its scheduler has started and while its
store answers a `SELECT 1` within 2 seconds (what it said is kept for a second, however many ask), else
503 `{"ok": false, "region", "why"}`: still starting, stopping (from the moment it is told to stop), or
the database can't be reached or didn't answer in time. The database's own error goes to the log, not to
`why`, as anyone may ask. One `SELECT 1` is out at a time: while the database doesn't answer, a later ask
waits on the same one rather than take another of the pool's connections, and once it has had its 2
seconds the answer is a 503 at once. A replica whose Postgres is down still answers its `/healthz`, but
would answer the tenants with 500s: a load balancer, Kubernetes and the router (Several regions, below) go
by `/readyz`.

```bash
# A task: the prompt, and maybe its files or a repository to clone; maxSteps, timeLimit (seconds) and model
# default to the tenant's limits and the service's model, and can't go past the limits. -> 201 {"id", "status"}
curl -s localhost:8080/v1/tasks -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"prompt": "the test in test_app.py fails, fix it", "workspace": {"files": {"app.py": "...", "test_app.py": "..."}}}'
curl -s localhost:8080/v1/tasks -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"prompt": "...", "workspace": {"git": "https://github.com/owner/repo", "ref": "main"}, "maxSteps": 30}'
# With a key of the client's own, a retry of the same request makes no second task (below).
curl -s localhost:8080/v1/tasks -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -H 'Idempotency-Key: order-4711' -d '{"prompt": "..."}'
# With outputs, up to 20 files of its workspace come back on the task when it ends (below):
# "outputs": [{"path": "report.md", "text": "..."}, {"path": "dist/summary.json", "problem": "missing"}]
curl -s localhost:8080/v1/tasks -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"prompt": "write what you find to report.md", "workspace": {"git": "https://github.com/owner/repo"}, "outputs": ["report.md", "dist/summary.json"]}'

curl -s localhost:8080/v1/tasks/$ID -H "Authorization: Bearer $KEY"             # the task, with its usage, cost, stats, result and outputs
# The tenant's latest 100 (or ?limit=), newest first, without their prompts and results unless ?full=1, and
# never with their outputs; with "next"
# when the page is full, the id that ?before= takes for the page after it.
# ?status= takes one status or several, separated by commas.
curl -s 'localhost:8080/v1/tasks?status=running' -H "Authorization: Bearer $KEY"
curl -s 'localhost:8080/v1/tasks?status=queued,running' -H "Authorization: Bearer $KEY"
curl -s "localhost:8080/v1/tasks?limit=20&before=$NEXT" -H "Authorization: Bearer $KEY"
# The tenant's limits, and what it has used of them (Quotas and usage, below).
curl -s localhost:8080/v1/limits -H "Authorization: Bearer $KEY"
curl -s -X POST localhost:8080/v1/tasks/$ID/cancel -H "Authorization: Bearer $KEY"
# Deletes an ended task's prompt, files, result, outputs, events and approvals; its row and its usage stay (below).
curl -s -X DELETE localhost:8080/v1/tasks/$ID -H "Authorization: Bearer $KEY"

# Its events (jig's --events lines) as server-sent events, each one's id its seq: those so far, the rest
# as they come, then "event: done" with the status, and the stream ends. Last-Event-ID (or ?after=)
# resumes after that seq.
curl -sN localhost:8080/v1/tasks/$ID/events -H "Authorization: Bearer $KEY"
curl -sN localhost:8080/v1/tasks/$ID/events -H "Authorization: Bearer $KEY" -H 'Last-Event-ID: 12'
```

A request is refused with 400 and the reason when a field is unknown or out of bounds, the model isn't a
Claude or DeepSeek one (the gateway serves the Anthropic API), a workspace file's path is absolute, goes
through `..` or names a folder, the workspace has both files and a repository, `outputs` isn't a list of 1
to 20 such paths (each a string of 512 characters at most, none twice, none with a NUL), or the prompt or a
workspace file's path or contents holds a NUL character (`\u0000`, which Postgres text can't hold and its
JSON operators can't read, so no store takes it); with 413 when the body is
over `maxBodyBytes`; with 429 when the tenant already has `maxQueued` tasks queued, or is at one of its
quotas (below). The list takes four parameters, `status`, `before`, `limit` and `full` (1, true, 0 or
false): any other, such as a misspelt `?stauts=running`, or one given twice, is a 400 rather than a list
of everything. A `before` that isn't the id of one of the tenant's tasks in this service is a 400 too,
`{"error": "before must be the id of one of your tasks here"}`, the same for an id that never was and
another tenant's; it used to be an empty page, which reads as the end of the list. A path that is no
route is a 404 `{"error": "No such route"}`, whatever the method; on a task's routes, a task that doesn't
exist or is another tenant's is a 404 `{"error": "No such task"}`, and a wrong method a 405. (Through the router, a path under `/v1/tasks/` whose id names no region is
answered by the router itself, with `No such task`.) A cancel
answers 200 for a queued task (it is cancelled at once), 202 for a running one
(its jig and everything it started are killed, and the task ends `cancelled`) and 409 for one that has
ended. A stream sends a comment every `heartbeatSeconds`, so proxies don't close it. It reads the stored
events 100 at a time, or fewer once they come to 4 MiB, and the next page only once the client has taken
the last. So it goes at the client's pace, and a client that reads slowly or not at all holds a page of
events in the service, not all of them. Events that come as the task runs wait in the store too while
the client is behind. A read of the store that fails is made again a second later, so a stream still ends
once its task has.

So that enough such streams can't run a replica out of memory, and every tenant's runs on it with it, a
tenant may have its `maxStreams` (20) event streams open at once on a replica, and a replica the config's
top-level `maxStreams` (200) across tenants. Past either, a stream is refused before any of its events is read,
with 429, `retry-after: 5` and `{"error": "The tenant has 20 event streams open, the most it may", "limit":
20, "open": 20}` (or the service's, "The service has 200 ..."). A stream counts until it ends or its client
goes away, even one asked for behind another request on the same connection. Each replica counts its own,
in memory: behind a load balancer, a tenant may have its `maxStreams` open on each replica.

**Idempotency-Key.** A create whose answer was lost (a timeout, a dropped connection, the router's 502)
may or may not have made its task, and posting it again would run, and bill, the task twice. A create with
an `Idempotency-Key` header can be sent again safely. The key is the client's own, 1 to 128 of letters,
digits, `_`, `.`, `:` and `-` (anything else, an empty header or one sent twice is a 400), it is the
tenant's, and it holds for 24 hours from the create that made its task:

- the first create with it answers 201 `{"id", "status"}`, as one without;
- the same body again answers 200 with that task's `id` and its `status` now (`queued`, `running` or what
  it ended as), and the header `idempotent-replay: true`. Nothing is made or started, and it isn't counted
  against `maxQueued` or the quotas, so it is answered even while a new task would be refused;
- another body answers 422, `{"error", "id"}` with the id of the task the key made. Bodies are compared as
  the bytes they came in, not as JSON: a retry must resend the same bytes, and a new task takes a new key.

A cancel doesn't free the key: the same create answers 200 with the cancelled task, as `cancelled`, for
the rest of the 24 hours, so a client that cancels a task and wants it made again must send a new key.

A create that was refused (400, 413, 429) records nothing: its key is free for the next try. The 429 for a
full queue is `{"error", "quota": "maxQueued", "limit", "used"}` with `retry-after: 5`. The queue has no
time it empties at, so the 5 is a fixed guess; it means nothing for a tenant whose `concurrency` or
`maxQueued` is 0.

What a key doesn't do. It is known to one store: another region's service, or one on another database,
makes the task again (Several regions, below). The request is checked before the key is looked up, so a
replay whose body no longer passes, after a change of the config (a model removed, a lower limit), is a
400. During a rolling upgrade a replica of the version before ignores the header and makes a task each
time, and a task it makes meanwhile is ended with its model read from its spec (none in the ledger if the
spec holds a `\u` escape). The key isn't shown on the task. Keys past their 24 hours are deleted beside the
folder sweep, so their table holds about a day of creates. It stops holding after its 24 hours, when the same key makes a new
task, or sooner if its task's row is removed from the database. There is no key for a cancel or an
approval's answer.

A task is `queued`, then `running`, then one of:

| status | when |
|--------|------|
| `succeeded` | jig exited with 0: the model finished |
| `stopped` | the run stopped short at a limit: steps (exit 2), the output limit or context window (3), repeating itself (6), the time limit (7, or the runner's stop past it), empty replies (8), an interruption (130) |
| `failed` | the model declined (4), or tool calls needed approval (5) |
| `cancelled` | cancelled through the API |
| `error` | anything else: jig's own failure (1, with the last line it printed), a workspace that couldn't be made, a folder past the disk cap, or the service stopping while it ran |

`stop` is how jig's run ended, from its `end` event (or its exit code, without one; a run stopped by a
cancel or by the service, with no `end` event, has stop `interrupted`), and `usage` and `cost` come from
that event too. A run stopped at the disk cap (below) is an `error` with stop `disk_limit`, though jig's
own `end` says `interrupted`; a task whose workspace alone is past the cap is an `error` before jig starts,
with no `stop`. A NUL character in `stop` or `error`, which come from what the run wrote, is stored as
U+FFFD.

`result` is the last text the run wrote (its last `text` event), on `GET /v1/tasks/:id` and, with
`?full=1`, in the list: the model's final reply when the run ended with one, the wrap-up when it stopped
at `max_steps`, and otherwise the last thing it said before it ended, whatever the task's status. So read
it with `status` and `stop`: a `stopped` task with stop `empty` (the model's last reply had no text) has
an earlier step's text, and a cancelled one what it had said so far. A reply cut off at the output limit
and continued is one `text` event per step, so the result is only its last part, with `resultTruncated`
false: the whole answer is in the task's `text` events, where they were kept. It is `null` while the task
is queued or running, and for a task whose run wrote no text, that never ran (cancelled while queued), or
whose replica was lost (ended when its lease ran out). It is kept even when the text was past `maxEvents`
or `maxEventBytes`, so its event wasn't. A text of more than `maxResultBytes` of UTF-8 is cut to its start, at the end of a
character, and `resultTruncated` is true; a NUL in it is shown as U+FFFD. On Docker and Kubernetes a
task's commands can write its events, so the result is the task's word, not the service's. It isn't in
the stream's `done`, the webhooks or the usage ledger.

`outputs` is how a task hands files back: in the request, a list of 1 to 20 paths in its workspace, each
once, relative and without `..` as `workspace.files`' paths are, 512 characters at most and not a name the
events would blank out as a secret, with any workspace
or none (the run may write the files itself). jig is given each (`--outputs`), and when its run ends by its
own doing, whichever way (the model finished, `max_steps`, the time limit jig keeps, an error, a cancel or a
stop it had the time to act on), it reads them and writes one `outputs` event just before its `end`. The
task then has `outputs` on `GET /v1/tasks/:id`: an entry for each path, in the order asked, `{"path",
"text"}` for a file that was read, `{"path", "base64"}` with its bytes for one that isn't valid UTF-8 or
holds a NUL (an image, an archive), or `{"path", "problem"}`:

| problem | the path |
|---------|----------|
| `missing` | has no file |
| `not_a_file` | is a folder, a symlink (to a file in the workspace too), a named pipe, a socket or a device, leads through a folder that is a link out of the workspace (whether or not a file is there), or can't be opened |
| `too_large` | is over 256 KiB (measured after secrets are blanked out, below, which can make a text longer), or would take all the files together past 768 KiB as the event's line holds them (JSON's escapes counted: a newline or a quote is two bytes; base64 is four bytes for three, so two files of 256 KiB that aren't text fit, and not a third); the files before it are kept |
| `not_text` | isn't valid UTF-8, or holds a NUL: only from a worker image whose jig is older than `base64` entries |
| `hidden` | lies in a path jig's file tools refuse (`local.hiddenPaths`, jig's own directory) |

The limits keep the event's line under the mebibyte a runner reads of one; a file past them must be pushed,
or split. As in every event, what looks like a secret in a text (an API key, a private key, a password's
value) is blanked out as `[REDACTED]`, so a file isn't always byte for byte what the run wrote; nothing is
blanked out in `base64`, which is the bytes as they are. `outputs`
is `null` while the task is queued or running, for a task that asked for none, and for one whose run wrote
no such event: one that never ran, whose jig was killed before it could write its end (a stop it didn't
act on within the grace, a lost replica) or failed before it had read its settings. It is kept even when the event itself was past `maxEvents` or `maxEventBytes`; within them, the
event is stored and streamed like any other, and counts toward both. It is never in the list (with
`?full=1` neither), the stream's `done`, the webhooks or the usage ledger.

With the local runner, jig reads the files on the service's machine as the service's user, of a folder the
task's commands wrote, so the read follows no link: the path must be a regular file whose real path lies in
the workspace, it is opened without following a link and without waiting (a named pipe isn't waited on),
and what was opened is checked again, by where its descriptor leads, before any of it is read. One thing it
can't tell: a hard link to a file outside the workspace is a file like any other. jig's sandbox keeps the
task's commands from linking to a file they can't read (the service's database, another task's folder), and
what they can read they could have copied; with `local.allowUnsandboxed` nothing keeps them from either.
On Docker and Kubernetes the read is inside the task's own container. There, a task's commands can write
events too, so, like the result, the outputs are the task's word: the service keeps only entries for the
paths the task asked for, the first for each, holds the texts to the same limits again, and replaces a NUL
with U+FFFD.

There is still no diff of the workspace and no `GET /v1/tasks/:id/diff`. Making one would run git on the
host over a repository the task's commands wrote, a files workspace has no commit to compare with, and on
Kubernetes the only way out of the pod is its log. So a task's files aren't retrievable as a whole: name
the ones you need in `outputs` (have the prompt ask for a patch in a file, say), or have the task push its
changes, or print them.

### Deleting a task, and retention

`DELETE /v1/tasks/:id` deletes what an ended task holds of the tenant's and the run's words: its events and
approvals, its prompt (an empty string from then on), its workspace (the files, or the repository's URL),
its `error`, `stats`, `result` and `outputs` (and the paths of the outputs it asked for). It keeps a slim row: `id`, `status`, `exitCode`, `stop`, `created`,
`started`, `ended`, `usage`, `cost`, the model, `maxSteps`, `timeLimit`, `approvals` and `mode`, and the
time it was deleted, `purged`, which every view of a task has (`null` until then). `stop` and `usage` stay
as the run reported them. The task's row of the usage ledger and its `Idempotency-Key` stay too: a deleted
task still counts toward `tasksPerDay` and the spending quotas, stays in the usage reports, and a replay of
its key still answers with its id. It answers 200 with the task as it is now, and again with the same
`purged` however often it is asked; 404 for a task that isn't the tenant's; 409, `{"error", "id",
"status"}`, for one that is queued or running, which is cancelled first. Any other method on a task's own
path but GET is a 405.

Once a task is purged, its `/events` and `/approvals` paths (an approval's answer too) are 410, `{"error",
"id", "purged"}`, rather than an empty stream or list that would read as a run that wrote nothing; a cancel
is the 409 of a task that has ended. A stream already open when the delete comes just ends with `done`. An
event or an approval that a replica still writes for the task is dropped, as one already stored is.

`retentionDays` in the config does the same to every task that ended longer ago than that, with no request.
The sweep runs beside the folder sweep (Scheduling, below): at each start and every tenth round of renewals,
none while a replica waits out a round after a failure, and with `keepTaskDirs` too. It purges 5 tasks in a
transaction, the oldest first, then lets the event loop go before the next 5, until none is left or the
service starts to stop. On SQLite a transaction holds the event loop while it runs: at the worst about 0.4 s
for a task with 64 MiB of events, so about 2 s a batch. A sweep that purged anything logs one line with how
many; one that failed logs an error, counts in `jig_service_store_errors_total{retried="false"}`, and the
next tries again. On Postgres one replica sweeps at a time (an advisory lock; the others skip that sweep),
and the database's clock says what is old enough. During a rolling upgrade, a replica of the version before
neither refuses a purged task's late events nor answers 410; one from before `outputs` purges a task without
its `outputs` column, which the API then shows as `null` though the row still holds it until the task is
deleted again through an upgraded replica (`DELETE` on a purged task blanks it again).

What a delete doesn't reach, so don't call it complete erasure: a task's folder kept with `keepTaskDirs`,
the service's and the gateway's logs, approval webhooks already posted, what the model's provider keeps,
and backups. An approval's POST still being tried (for up to a minute after the task asked) is stopped by
the `DELETE`, with no further try, on the replica that takes the delete; one being tried by another
replica goes on to its last try. A POST stopped so is counted neither `delivered` nor `failed` in
`jig_service_webhook_deliveries_total`, as the endpoint didn't fail it. The retention sweep stops none:
it deletes tasks that ended `retentionDays` ago, by when no try is left (unless that is set to under a
minute).

On SQLite the freed bytes are overwritten with zeros in the database's file, but copies can
stay in its `-wal` file until that is next reset (a checkpoint with no reader, or the service's stop). On
Postgres the rows stay dead in the table until vacuum, and in WAL archives and on standbys as long as those
keep them. There is no delete of a task's row or its ledger row, no retention per tenant or of the events
alone, and no delete of many tasks at once or by the admin key.

What the API doesn't have, and why. An error is a sentence in `error`, with no `code` beside it: codes
would be a contract across every route's refusals, which nothing here needs yet. There is no OpenAPI
description, and a 405 names the method in its `error` but sends no `Allow` header. Only the list,
`/v1/usage` and `/v1/limits` refuse parameters they don't know: the other routes read one at most. The
list filters by status only, not by when a task was created or ended, which would need an index of its
own to page through. A list in several statuses is read a status at a time, each through the index one
status uses, and merged: one query for all of them would walk the tenant's whole history. The list has no
`?region=all`, as a page across regions would need a cursor for each. `/v1/limits` leaves out the regions
a tenant may use, which only the router knows, and its open streams, which each replica counts for
itself. And the check of `before` reads the task's whole row, prompt included, once a page.

### Scheduling

The scheduler starts queued tasks while fewer than `concurrency` run in all and fewer than the tenant's own
`concurrency` of its, taking the tenants with work queued in turn, from the one after the last to get a
slot: a tenant that queues a thousand tasks takes one slot at a time like the others, and doesn't hold back
another's one. It reads only the next task of the tenant whose turn it is, never the whole queue, so a long
queue doesn't slow the service. A task is claimed in the store (`queued` to `running`) before it starts, so
it never runs twice, and the running tasks are counted there, so replicas sharing the store keep to the
caps together (below).

A running task is leased to the service (the replica) that runs it, for `leaseSeconds` (30), and the lease
is renewed every third of that while the run goes on. A task whose lease ran out has lost its replica (it
crashed, was killed, or lost the database) and is marked `error` by whichever replica sees it first, as it
renews its own; it isn't run again, since its workspace is half changed, and what was still queued runs. So
a crashed service's tasks end up to `leaseSeconds` after it is gone, and a service that restarts ends them
in its first round, a third of `leaseSeconds` after it starts. A replica that finds it no longer holds a
task it runs (its lease ran out while the database was away, or while the replica was frozen) stops the
run: at its next round of renewals, or at the run's next event if that comes first, as the store keeps no
event, approval or outcome for a task that has ended, whoever writes it. So a task that has ended has all
the events it will ever have, which its streams count on when they say `done`. After a round of renewals that
failed, or that took longer than two thirds of `leaseSeconds` (its queries hung while the database was cut
off, and went through once it came back), a replica's next round that gets through in time renews its
leases and ends no task; the round after ends those whose lease ran out. A replica that starts ends no task
before its first round either. So when the database was lost or hung for every replica for longer than a
lease, each has a third of `leaseSeconds` after the first gets through again to renew its own before
another ends them, and that holds for a replica that starts as it comes back too. A round that takes longer
than a third of `leaseSeconds` is logged as a warning. One that takes up to two thirds still ends tasks,
but not those whose lease ran out within what it took past a third: its queries may have hung while the
database was cut off for a shorter time, which another replica's lease ran out in. So a database that is
always slow still has a crashed replica's tasks ended, that much later. And while rounds fail
on and off, a crashed replica's tasks aren't ended until two in a row get through, or a replica's start
and its first round do. A SIGTERM or Ctrl+C kills the runs and marks them `error`;
the service claims no more tasks from the moment it starts to stop, so one posted meanwhile stays queued,
for another replica or the next start. The replica that ends a crashed one's task stops what its runner can
reach of the run (a Kubernetes Job, a Docker container on its own daemon, or on Linux a local jig on its own
machine, below), which would otherwise go on spending. For a local jig that means the same machine and the
same `dataDir`: the run's `run.json` is in its task's folder there.

A task's folder (`dataDir/tasks/<id>`) is removed as its outcome is stored, so a service that crashed, was
killed or lost its machine leaves the folders of the tasks it ran. The scheduler sweeps them, with the
local and Docker runners, which list the folders: at each start, and every tenth round of renewals (none
while a replica waits out a round after a failure, above). A folder whose task ended over `leaseSeconds`
ago is removed. So is one whose task the store doesn't have, once neither the folder nor a file directly in
it has changed for `leaseSeconds`, or 10 minutes if that is longer. Before it removes a folder, the
scheduler has its runner's `abandon` stop what it can reach of the run, where the runner has one. A queued
or running task's folder is kept, as is a warm worker's (`pool_<hex>`, below), and with `keepTaskDirs` none
is removed. The sweep at start runs while the service already takes requests, one folder at a time, and a
stop waits for the folder it is on. Each removal is counted in `jig_service_task_folders_removed_total`.
Replicas that share a `dataDir` must share the database too: a service with a database of its own takes the
others' folders for leftovers, and removes those that haven't changed for 10 minutes, a quiet run's among
them.

A write of a run's events, approvals or outcome that fails (a dropped connection, a failover) is tried
again, after 100 ms and then twice as long each time up to 2 s, until half of `leaseSeconds` has gone by
since the first try began: within that, the run goes on, and its outcome and cost are stored as they would
have been. Only a write that still fails stops the run, as an `error`; an outcome that can't be stored is
left to its lease, which ends the task as an `error` with nothing spent in the usage ledger. During a
cancel or a shutdown, a write of a run's events or approvals isn't tried again, as the run is stopping:
past the first failure, its events aren't stored. Its outcome is still tried again. On Postgres, an error in the data itself (SQLSTATE class 22 or 23) isn't
tried again, as it would fail each time.

A SQLite database whose disk is full (SQLite's `SQLITE_FULL`) is tried again like any other failure:
stopping a run can't make room, and the task that filled the disk is stopped by its disk cap and its folder
removed, which makes room for the other runs' tries. That saves their writes to the database, not the
runs themselves where `dataDir` is on the same file system: their own files are on the full disk too, so
jig or its commands fail writing them and those tasks end as errors, as the warning at the start says
(The disk cap, below). A run whose events still can't be written after half a lease
ends as an `error` that says the service's database couldn't be written because its disk is full. Before
a run's outcome is tried again after that failure, its folder is removed (unless `keepTaskDirs`), as it may
be what filled the disk. The API's own writes (a new task, an approval's answer) are answered 503 with
`retry-after: 30` and `{"error": "The service's database is out of disk space"}`, not 500. `/readyz` stays
200, as reads still work. Other signs of a full disk (a quota, a `-shm` file that can't grow, a journal that
can't be made, Postgres's own disk) come as other errors, and are plain store failures. With `keepTaskDirs`,
or a disk that something else filled, nothing makes room: the outcome is given up on after half a lease, and
the task ends when its lease runs out, with the lease's text.

### Several replicas, on Postgres

With `"database": "postgres://user:password@host:5432/jig?sslmode=require"` (or the URL in
`JIG_DATABASE_URL`, which takes the config's place, as a password belongs in a secret), the state is in
Postgres, through `server/pg.ts`, a client of jig's own with no dependencies (SCRAM-SHA-256, md5 or
cleartext logins; `sslmode=require` checks the server's certificate against the system's CAs, or the file
in `sslrootcert`), and several replicas of the service share it: each runs the same config, with a
`replicaId` of its own (the host's name, the process's id and a random part, by default). The schema is
moved on by the `jig_schema` table, under a lock, so replicas starting together do it once. A replica of
the version before goes on running against the schema once a newer one has moved it, but refuses to start
again; a task it finishes meanwhile has a `null` result (the columns came with schema 7, SQLite's 8), and
`null` outputs, whatever its run handed back (the column came with schema 10, SQLite's 11; it gives its jig
no `--outputs` either).

A task posted to any replica is in the one queue, and whichever replica has a slot first runs it. A claim
counts the running tasks in the database under a lock it holds to its transaction's end, so `concurrency`
and each tenant's own hold across the replicas, and two can't both take the last slot; the turn among
tenants is each replica's own. The lock and the claim are sent to the database together, and it commits
without waiting for the replica again, so the lock, which every replica's claims wait for, is held only
while the database works: a replica that is busy, or frozen, in the middle of a claim holds up no other.
So a claim that was sent is carried out though its replica died meanwhile: that task is `running` for a
replica that is gone, and ends as an error when its lease runs out, as a crashed replica's tasks do. For a
replica that lives, the database gives up on a claim (its `statement_timeout`, set for those statements)
before the replica's own wait for the query is over, so none is made after the replica was told it failed.
A run's events are stored and announced (`NOTIFY jig_events`), so a stream
through any replica gets them as they come; a cancel through a replica that doesn't run the task marks it
and announces it (`jig_cancel`), and the one that runs it stops it, or finds the mark when it renews its
leases. While a replica's connection that hears these is lost, its streams read the database every second,
and it connects again. A create is sent the same way as a claim: the tenant's lock on its new tasks, the
look for its `Idempotency-Key`, the counts of its caps and the insert go to the database together, and it
commits without waiting for the replica, so a replica that is busy, or frozen, in the middle of a create
holds up no other's creates for that tenant, and the database gives up on a create that waits too long
before its replica does. That create, and one whose turn in its replica or whose connection didn't come in time
(below), is answered 503 with `retry-after: 2` and `{"error": "The service's database is too busy to answer:
try again"}`, and made no task: a client posts again. A create that was sent is made though its replica died before answering: the
client that had no answer posts again, with its `Idempotency-Key` if it wants one task. The transactions
still made a statement at a time (a tenant's API keys replaced, a task purged) are ended by the server once
left idle for over a minute (`idle_in_transaction_session_timeout`, which each connection asks for), so a
replica that freezes or is cut off in one holds its locks that long at most, not until the server's TCP
keepalive notices. A tenant's creates wait for each other all the same, under its lock, and a replica has
two of a tenant's in the database at a time, one at work or waiting for the lock and one behind it; the
rest wait in the replica itself, in the order they came, each for as long as a query waits for a
connection at most (below), once for its tenant's turn, once for the replica's and once for the
connection, so three times that at worst; and the creates of all its tenants together leave two of its
pool's connections alone. So whatever holds a tenant's lock (a replica of a release before this one,
frozen in a create it made a statement at a time, held it for up to that minute), the other tenants' tasks
are still made through the replica, its leases renewed and its runs' events and outcomes stored: a pool
that one tenant's waiting creates filled had the replica's own tasks ended as a gone replica's, past a
lease. (With a pool of four or fewer, one of a tenant's creates is in the database at a time.) A
replica that crashes leaves its runs going until another ends its tasks as `error`, once their leases run
out, and stops their Jobs or containers (above); the others go on. A database that all of them lose for
longer than a lease ends none of their tasks: once it is back, each waits a round of renewals before it
ends another's, as does one that starts then (above), and the folders a crashed replica left are swept
(above). SQLite takes several processes on one machine too, with no announcements: streams read it every
second, and a cancel is found as leases are renewed.

Each replica opens at most 10 connections to Postgres (and one more, which listens), and a query waits for
one while all are in use, 10 seconds at most: past that it fails as one that took too long does, so the
scheduler tries it again within its lease's deadline rather than wait on, and a request gets a 500. A
create that waits its turn behind its tenant's others, or behind all the tenants', fails likewise after as
long.
`"databasePool": {"max": 20, "acquireTimeoutMs": 5000}` sets both (`max` 1 to 1,000, `acquireTimeoutMs`
100 to 600,000; no other key); it is only for a Postgres database. Count `max` plus one per replica against
the server's `max_connections`. `jig_service_db_pool_connections` (Metrics and logs) shows the connections
open and idle, and the queries waiting for one.

### Approvals

A task posted with `"approvals": true` asks before the tool calls its `mode` doesn't allow (`plan`, `ask`
or `edits`, the default: jig's `--mode` values but `auto`), and a person answers through the API while it
waits; one without runs with `--yes`, as before. Its jig gets `--mode <mode> --approve-via
<internalBaseUrl>/internal/approvals --approval-timeout <the tenant's approvalTimeout>` in `--yes`'s place,
and where it would ask at a terminal it writes an `approval_request` event and waits for the answer. The
approval exists once that event is stored.

```bash
curl -s localhost:8080/v1/tasks -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"prompt": "...", "approvals": true, "mode": "ask"}'
# {"approvals": [{"id": "ap_1", "step", "tool", "description", "requestedAt", and once answered "decision", "always", "by", "decidedAt"}]}
curl -s localhost:8080/v1/tasks/$ID/approvals -H "Authorization: Bearer $KEY"
curl -s localhost:8080/v1/tasks/$ID/approvals/ap_1 -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"decision": "allow", "always": true}'
```

An answer is 200 with the approval, 404 for one the task hasn't asked for (or not yet), and 409 for one
answered already or a task that has ended. `allow` runs the call, and with `always` is the terminal's
"always" answer; `deny` is the terminal's no, and the model reads that the user declined. A task's view
has `approvals`, its `mode` and `pendingApprovals`, how many wait for an answer (0 once it has ended).
With no answer within the tenant's `approvalTimeout` (600 seconds), jig takes a deny; the task's time limit
runs on while it waits. jig's own `approval` event says how each was answered in the end (`by`: `api`, or
`timeout`), and that is the record the list shows. An approval asked for past `maxEvents` or `maxEventBytes` isn't stored, so
it times out as a deny. The answer jig is given is always the API's, though: on the Docker and Kubernetes
runners (and on the local one without a sandbox) a task's commands can write its events, so the record of
how jig acted is only as good as they are. An `approval` event that says the API answered when it didn't,
or answered otherwise, is left out of the record (and logged), and a timeout is only ever a deny.

jig waits on a second listener, `internal` (`{"host", "port"}`, 127.0.0.1:8082 by default), which serves
only `GET /internal/approvals/<id>?wait=<seconds>` and `GET /healthz`. Its Bearer is the task's gateway
token, checked as the gateway checks it, so a task gets only its own approvals' answers; the request is
held until the answer comes, for 30 seconds at most, then gets 200 `{"decision", "always"}`, or 204 while
there is none. `internalBaseUrl` is where the tasks reach it (`http://<internal host>:<port>` by default):
`http://api:8082` on the Docker network, the `jig-api-internal` Service on Kubernetes. Any replica can
hold the request: an answer given through another is announced on Postgres (`NOTIFY jig_approvals`), and
found within a second on SQLite. Replicas on one machine each need a port of their own for it, as for the
API.

A tenant with `approvalWebhook` (a URL) and `webhookSecretEnv` (the variable that holds its secret, which
must be set) is told of each approval as it is stored: a POST of `{"task": <id>, "approval": {...}}`,
signed in `x-jig-signature: sha256=<hex HMAC-SHA256 of the body, keyed by the secret>`. One that fails (not
2xx, or no answer in 10 seconds) is tried again 3 times, 1, 2 and 4 seconds apart; the run never waits on
it. A redirect is not followed but counted as a failed try, as it could send the signed POST anywhere the
service can reach. Each approval is counted once in
`jig_service_webhook_deliveries_total{tenant,kind,result}` (`kind="approval"`), `delivered` or `failed`
(after the last try), and `JigWebhookFailures` alerts when over half of a tenant's fail. One whose tries are
cut off by the service stopping, or by its task's `DELETE`, is counted neither way. Each tenant with a
webhook starts at 0 for both, so the first failures show.

A tenant with `taskWebhook` (a URL, with the same `webhookSecretEnv`) is told as each of its tasks ends: a
POST of `{"task": <id>, "status": <the status it ended with>}` and no more, from the replica that ended it,
with the same signature, tries and rule on redirects, counted with `kind="task"`. It is sent at most once and
on a best effort: `GET /v1/tasks/<id>` is the record, and a client that must know of every end polls for
the ones it wasn't told of. An end is not posted:

1. for the tasks ended as the service stops (stopped as errors, or ending in its last moments): the webhooks
   close before the runs are stopped. With a single replica, that is every restart;
2. for the queued tasks cancelled at a start because their tenant left the config;
3. when the store's reply to the end was lost (the task has ended, but the replica can't tell it was the one
   to end it), or a task whose lease ran out couldn't be read back;
4. when the replica that ends the task has a config with no `taskWebhook` for the tenant, as in the middle of
   a rollout that adds it;
5. while 100 of the tenant's POSTs wait on its endpoint (an end past that is counted `failed` at once, and
   the service warns once until some finish), or after its 4 tries failed.

### Quotas and usage

A tenant's `quotas` cap what it may start in a UTC day, and what its tasks may spend in a UTC day or month:

```json
{ "id": "acme", "keys": ["..."], "quotas": { "tasksPerDay": 500, "usdPerDay": 50, "usdPerMonth": 1000 } }
```

Each is no limit when left out. `tasksPerDay` counts the tasks the tenant created that day, whatever became
of them; `usdPerDay` and `usdPerMonth` add up the cost of its tasks that ended that day or month, from the
usage ledger (below). A task posted at one of them is refused with 429, `{"error", "quota", "limit",
"used", "resetsAt"}`, `resetsAt` being the start of the next UTC day (of the next month, for
`usdPerMonth`), and `retry-after` the seconds until then. A create answered with an earlier task for its
`Idempotency-Key` (The API, above) is not a new task: it counts for no quota. They are counted with the task's insert, under a
lock of the tenant's (Postgres's, or SQLite's write lock), so replicas can't both let in a tenant's last
task of the day; `maxQueued` is counted the same way. The USD quotas count only tasks that have ended, so
the tasks running when one is reached can take the tenant past it by what they spend: the service only
refuses new tasks, and spending is held as it happens by the gateway, which sees every model call (each
task's `budgetUsd`, and its own limits, below). And the ledger they add up holds only what the runs said
they spent (below): a run killed or lost counts 0, so does one of a model `src/prices.ts` has no price for
(a gateway's alias, unless its replies name the model they came from), and one whose commands forged its
`end` event counts what that says. The gateway's own quotas (`dailyUsd`, `monthlyUsd`) and budgets are the
hard limit.

Each task that ends, however it ends (a cancel before it started, or a replica lost, too), writes a row of
the ledger, the `usage` table, in the transaction that ends it, once: `tenant`, `task`, `day` (the UTC day it
ended, `YYYY-MM-DD`), `model`, `status`, `input`, `output`, `cache_read`, `cache_write`, `cost_usd` and
`seconds` (from its start to its end; 0 if it never started). The tokens and cost are those of jig's `end`
event, as the task's view has them: a run with none (killed, or lost with its replica) counts 0, as does
the cost of one whose `end` has none (`null`: a model without a price), and on the Docker and Kubernetes
runners (and on the local one without a sandbox) a task's commands can write that event, so for what a
tenant must pay the gateway's counts are the record. Tasks that ended before the ledger came have no row.

```bash
# The tenant's own usage, by UTC day, model or both (day,model), over from..to (both included; this month
# to today by default, 366 days at most):
# {"from", "to", "rows": [{"day", "model", "tasks", "input", "output", "cacheRead", "cacheWrite", "costUsd", "seconds"}], "total": {...}}
curl -s 'localhost:8080/v1/usage?from=2026-11-01&to=2026-11-30&group=day,model' -H "Authorization: Bearer $KEY"
# The same rows as CSV, with a header line.
curl -s 'localhost:8080/v1/usage?group=model&format=csv' -H "Authorization: Bearer $KEY"
# Every tenant's, each row with its tenant, or one tenant's, to the admin key.
curl -s 'localhost:8080/admin/usage?from=2026-10-01&to=2026-10-31&group=model&format=csv' -H "Authorization: Bearer $JIG_ADMIN_KEY"
curl -s 'localhost:8080/admin/usage?from=2026-10-01&to=2026-10-31&tenant=acme' -H "Authorization: Bearer $JIG_ADMIN_KEY"
```

Rows are sorted by what they are grouped by, and a day or model with no task is left out; a range or group
that isn't one, or a parameter given twice, is a 400. `/admin/usage` is there only with `adminKeyEnv` in
the config, the environment variable that holds the admin key (which must be set, and may hold no
whitespace, such as a Secret's trailing newline: the service won't start with one); without it every
`/admin` route is a 404. The ledger is jig's own report of what its runs said they spent. To bill a
month, use the gateway's counts (`GET /usage?tenant=<id>&from=&to=`, below), and the admin's CSV to break
them down by model or to check them against.

```bash
# What the tenant may do, and where it stands:
# {"tenant", "region", "limits": {"concurrency", "maxSteps", "timeLimit", "budgetUsd", "maxQueued", "approvalTimeout", "maxStreams", "quotas"},
#  "used": {"queued", "running", "tasksToday", "usdToday", "usdThisMonth"}, "resets": {"day", "month"}}
curl -s localhost:8080/v1/limits -H "Authorization: Bearer $KEY"
```

`GET /v1/limits` lets a tenant read its caps before it is refused at one. `limits` holds the tenant's own
and the service's defaults where it has none, with only the quotas it has; `used` always holds all five
counts; `resets` is when the next UTC day and month start. The counts are read with the queries a new
task is admitted by, but outside its lock, so they can be a task behind. `usdToday` and `usdThisMonth`
count ended tasks only, as the quotas do. `maxStreams` is per replica, and the streams open now aren't
reported. Each region answers for itself. It takes no parameter (400).

### Metrics and logs

With a `metrics` block, `{"host", "port"}` (host 127.0.0.1 by default), each replica serves its metrics in
Prometheus's text format on a listener of its own, which answers only `GET /metrics` and `GET /healthz`:
apart from the tenants' API, and from the internal listener the tasks reach. Without the block there is
none. A label is never a key, a token, a prompt or a task's id: a route is its template (`/v1/tasks/:id`).
The probes, `/healthz` and `/readyz`, are routes of their own, and `JigApiErrors` leaves them out: a
`/readyz` that answers 503 is a replica that can't reach its database, not a tenant's request that failed.

| metric | what |
|--------|------|
| `jig_service_http_requests_total{route,status}`, `jig_service_http_request_seconds{route}` | the API's requests, and their seconds to the end of the response (an event stream's lasts as long as it is followed) |
| `jig_service_tasks_created_total{tenant}`, `jig_service_tasks_refused_total{tenant,reason}` | tasks posted, and refused: `queue` (`maxQueued`), `quota`, or `invalid` (a 400, 413 or 422), each at 0 from the start |
| `jig_service_tasks_replayed_total{tenant}` | creates answered with an earlier task, for their `Idempotency-Key`, at 0 from the start |
| `jig_service_tasks_ended_total{tenant,status}`, `jig_service_run_seconds{status}` | tasks ended, and their seconds from start to end |
| `jig_service_queue_seconds`, `jig_service_start_seconds{start}` | seconds from a task's creation to its start, and from its start to jig's first event, `warm` or `cold` |
| `jig_service_pool_idle`, `jig_service_pool_takes_total{result}` | warm workers waiting, and the tasks started with a pool: `hit` (a warm worker took it) or `miss` (it started cold) |
| `jig_service_approval_wait_seconds{decision}` | seconds from an approval's request to its answer: `allow`, `deny` or `timeout` (a timeout by jig's events' times) |
| `jig_service_webhook_deliveries_total{tenant,kind,result}` | approvals (`kind="approval"`) and task ends (`task`) posted to a tenant's webhooks: `delivered`, or `failed` once its last try failed (a task end past the 100 waiting, at once) |
| `jig_service_lease_errors_total`, `jig_service_store_errors_total{retried}` | rounds of renewing the leases that failed, and tries of reads and writes of the store that failed outside a request: `true` when the try was made again (which may then have got through), `false` when it was given up on, each at 0 from the start |
| `jig_service_task_folders_removed_total` | task folders that runs left (a crashed replica's), which this replica's sweep removed (Scheduling, above), at 0 from the start |
| `jig_service_tasks_purged_total{reason}` | ended tasks whose content this replica deleted: `api` (a `DELETE`, counted once however often it is repeated) or `retention` (`retentionDays`), each at 0 from the start |
| `jig_service_cost_usd_total{tenant}`, `jig_service_tokens_total{tenant,kind}` | what the tasks spent, from their end events (`kind`: `input`, `output`, `cache_read`, `cache_write`) |
| `jig_service_db_pool_connections{state}` | on Postgres, the replica's connections to it: `open` (in use or idle), `idle`, and `waiting`, the queries waiting for one |
| `jig_service_event_streams{tenant}` | event streams open on this replica (`maxStreams`), the config's tenants at 0 from the start |
| `jig_service_tasks{tenant,status}`, `jig_service_queue_oldest_seconds{tenant}` | tasks `queued` and `running`, and how long each tenant's oldest queued task has waited |
| `jig_service_approvals_pending`, `jig_service_replicas` | approvals of running tasks waiting for an answer, and the replicas up |

The counters and histograms are the replica's own, a task counted by the replica that ended it (that
started it, for its queue's seconds), so their sum over the replicas is the service's. Queued tasks
cancelled at the start because their tenant left the config aren't counted in
`jig_service_tasks_ended_total`; the service logs how many. The last two rows are read from the store at
a scrape, at most every 5 seconds however many scrape, and are the whole store's: on Postgres each
replica gives the same numbers, so take their max, not their sum. A replica is up while its heartbeat in
the store, written every third of `leaseSeconds`, holds: it is forgotten as it stops, or a lease's length
after it crashed.

Every response, from each listener, carries `x-request-id`: the client's, if it sent one of at most 128
letters, digits, `_`, `.` and `-`, or else one of the service's own. It isn't passed to the runs. The
service's lines on stderr are `jig service: ...` with their fields after them, or with
`JIG_LOG_FORMAT=json` one JSON object a line (`ts`, `level`, `component`, `msg`, then fields such as
`request`, `tenant`, `task` and `err`); `JIG_LOG_LEVEL` (`info` by default) is the least a line must be. At
`debug` there is a line for each request (its `request`, method, path, status, `ms` and `tenant`) and for
each task started and ended; at `error`, a request that failed (a 500) and the store's failures, with the
error as `err`.

`deploy/observability/` has what watches a fleet: `prometheus.yml` scrapes the service's, the gateway's
and the router's metrics listeners (the Kubernetes pods that ask to be, or addresses written down);
`alerts.yml` holds Prometheus rules for a queue backing up, tasks or requests failing, failovers, an
upstream's breaker open, a provider's keys used up, quota refusals, webhooks failing, a region
down, and the store's, the leases' or Redis's errors; and `grafana-dashboard.json` is a dashboard of all
three, by region. Of the store's, `JigStoreErrors` (critical) is for reads and writes given up on, when
tasks aren't started or a run's events or outcome aren't stored, and `JigStoreDegraded` (a warning) for
every failed try, one a retry got through too, so it alone doesn't mean anything was lost. In
`deploy/k8s/` the service's metrics listener is on port 9180 and the gateway's on 9181, the pods carry
`prometheus.io/scrape` and `prometheus.io/port`, and NetworkPolicies let only the `monitoring` namespace
reach those ports (the tenants' API from anywhere, the internal listener and the gateway from the pods
in `jig`).

### Clones and gitHosts

A task's `workspace.git` is cloned before jig starts. The local and Docker runners clone it in the
service's own process, outside the sandbox or the container, on the network of the machine the service
runs on. The tasks' commands may have no network, but the clone does. So list the hosts tenants may clone
from in `gitHosts`, for either runner. The service warns at the start when one of them clones without it.

`gitHosts` limits hostnames, not ports: any port on a listed host can be cloned from. Each entry is a
hostname as it is in a URL: an IPv6 address in brackets (`[fd00::1]`), an international name in punycode
(`xn--...`), and no trailing dot. Case doesn't matter. An entry with a scheme, a port or a path
(`https://github.com`, `github.com:443`) would match no URL, so it is refused at the start. A listed name
is cloned from whatever address it resolves to. git is given the URL as it was checked, in its normal
form, so `https://allowed.host\@inside/` is cloned from `allowed.host`.

With `gitHosts`, a redirect is not followed, as it could lead off them. A URL must then be the one the
host serves the repository at: GitLab's needs its `.git`, and a renamed repository its new name. A clone
the host redirects is `git clone failed: the git host answered with a redirect, which isn't followed; ...`
to the tenant, which says no more of where. Without `gitHosts`, any host may be named, and git follows a
redirect on the clone's first request, as it does by default.

A clone may take 2 minutes. One that fails otherwise is `git clone failed (exit N)` to the tenant, or
`git clone failed (SIGTERM)` when it ran past that. What git said (the hosts and ports it tried, and how
they answered) goes only to the log of what ran the clone: the service's, on the local and Docker
runners, and the task pod's on Kubernetes, which is deleted with its Job.

`gitHosts` is checked when a task is posted, and again as it starts. A task queued before `gitHosts` was
set, or before its host was taken out of it, is not cloned: it ends as an `error` that says so.

The Kubernetes runner clones in the task's pod (`server/worker.ts`), on the pod's network, which
`deploy/k8s/networkpolicy.yaml` limits: the git host needs a rule there too (below). `gitHosts` still
applies there, checked by the service as above, and with it the worker follows no redirect. What git said
of a clone that failed is a `worker` line in the pod's log, not in the service's.

### The local runner

Each task gets a folder in `dataDir/tasks/<id>/`: `work/`, the project jig works in (the files written
there, or the repository cloned with `--depth 1`, no hooks and only `gitProtocols`), `home/`, its `HOME`
and `JIG_HOME`, and beside them, outside the project, the events and stats files and `output.log`, what
jig printed. The folder is removed once the task has ended and its outcome is stored (unless
`keepTaskDirs`), as the Docker runner's is. jig runs as

```
jig --sandbox --yes --model <model> --base-url <gatewayBaseUrl> --max-steps <n> --time-limit <s>
    --events <dir>/events.jsonl --stats <dir>/stats.json -C <dir>/work -
```

with the prompt on stdin, in a process group of its own, so a cancel, or the time limit plus `graceSeconds`
when jig hasn't stopped itself, reaches everything it started: SIGTERM, then SIGKILL after 5 seconds. Its
environment is the service's `PATH`, `LANG`, `LC_ALL` and `TZ`, its own `TMPDIR` (`home/tmp`),
`GIT_CEILING_DIRECTORIES` set to the task's folder (so neither jig nor git takes a repository `dataDir` lies
in, the service's checkout say, for the task's, and the sandbox doesn't let commands write it), and as its API key
(`ANTHROPIC_API_KEY`, or `DEEPSEEK_API_KEY` for a DeepSeek model) the task's gateway token:
`jgt1.` + base64url(`{"tenant", "task", "exp", "budgetUsd"}`) + `.` + base64url(HMAC-SHA256 of what comes
before the dot, keyed by `JIG_GATEWAY_SECRET`), good until the time limit, the grace and a minute more. No
provider key, and nothing else of the service's, reaches it. The runner reads the events file as jig
writes it, into the store and to the streams.

`--sandbox` makes jig fail with `No sandbox: ...` when it can't make its sandbox (bubblewrap missing, or a
check of it that fails or takes over 5 seconds), so the task ends as an `error` rather than run its
commands, with `--yes`, directly on the machine, where they could read and write the database and the
other tasks' folders. For the same reason the service doesn't start on the local runner where jig has no
sandbox, and says why. `"local": {"allowUnsandboxed": true}` lets it, and runs jig without `--sandbox`
(which uses its sandbox where it can, and runs the commands on the machine where it can't): only with a
single tenant, whose tasks may then reach the service's files. The other runners don't read it.

The runner writes the run's process to `run.json` in the task's folder: its pid and host, and on Linux the
boot's id and the process's start time. jig runs detached, so a service that crashes, or is killed, leaves
it running; when the task's lease has run out, the service that ends it (the same one restarted, say)
reads `run.json` from its own `dataDir`, so it has to have the same one. It sends jig's process group
SIGTERM, then SIGKILL after 5 seconds, if it is on the same host and boot and a process by that pid started
when jig did (so not another that has its pid since). On macOS, where there is no start time to check, it
does nothing, and the run goes on until jig's own `--time-limit` stops it.

jig's sandbox lets a task's commands read the whole machine and write the temp folders (`/tmp`, `/var/tmp`
and `$TMPDIR`), so the runner writes the task's jig user settings (`home/.jig/settings.json`) with
`hiddenPaths`: `dataDir`, the SQLite database's files, the folder the service's config file is in, the git
checkout `dataDir` is in, if any (the service's own, run from one, whose files `GIT_CEILING_DIRECTORIES`
doesn't hide), with its superproject if it is a submodule, or its main checkout if it is a worktree, and
the config's `local.hiddenPaths`. A hidden folder that
holds the project hides all in it but the project and the home directory beside it (README: hiddenPaths), so a
task's commands work in their project and read their home as before, but can't read or write the other
tasks' folders, their own events, stats and `output.log`, or the database, in a temp folder too:
bubblewrap puts an empty folder over `dataDir` and binds the two back as they were, and Seatbelt denies
`dataDir` but for them. jig's file tools refuse the same paths. jig keeps a long command output, and
`--keep-inputs`' copies, in `$TMPDIR`, which is why each task has its own there, in its home: in a shared
one the other tasks' commands could read and write them. What the tasks still share is the machine: its
kernel, without `local.isolation` (below) `/tmp` and `/var/tmp` (where a command can leave a file for
another, by its path), and on
macOS its processes and `localhost`: Seatbelt lets a command see and signal the processes of the user
it runs as, the service's own among them, whose environment holds `JIG_GATEWAY_SECRET` and the provider
key. So on macOS the local runner is for one tenant you trust; the Docker and Kubernetes runners keep
tenants apart. On every system, outside the hidden paths, a command reads whatever the service's user can
(its `~/.ssh`, `~/.aws`, `.pgpass`), and connects to the Unix sockets there (Docker's, a local Postgres's
or Redis's, an ssh-agent's; with `local.isolation`, only those outside `/tmp`, `/var/tmp` and `/run`),
which cutting the network off doesn't close. So run the service as a user of
its own, with nothing it doesn't need, and list what else is secret in `local.hiddenPaths` (that user's home
directory, say, unless the toolchains the tasks use are installed there). The config's folder is hidden
when the service starts with `--config`; a program that calls `startService` itself passes the config's
path as `configFile`.

**`local.isolation`.** On Linux those settings also hold `"isolation": "service"` (README: settings), so a
task's commands see nothing of the places a machine's users share whatever the file permissions say. This
is the default there, and a change: local tasks no longer see the machine's `/tmp`, `/var/tmp` or `/run`.
`"local": {"isolation": "shared"}` gives them back, as before; so does `local.allowUnsandboxed`, since
only the sandbox can do it, and the two together are refused. With it:

- `/tmp` and `/var/tmp` are the task's own, in one of two ways. With `dataDir` outside them, they are the
  task's `$TMPDIR` (`home/tmp`), the same folder under three names, kept from one command to the next. With
  `dataDir` in `/tmp` (or `/var/tmp`), that one is a new, empty folder for each command, with the task's
  project, home and `$TMPDIR` bound on top: private too, but a file a command leaves in `/tmp` is gone
  with it, so `$TMPDIR` is where to keep one (jig tells the model which it is). The service warns of it. (Outside
  the service, jig does the same where the project, a hidden path or jig's directory lies in `$TMPDIR`:
  bound at `/tmp`, the folder would show them a second time, without the sandbox's protections.)
- `/run` is empty (and `/var/run`), and `/dev/shm` each command's own. So there is no D-Bus, no
  `docker.sock`, no socket in `/run/postgresql`: a database a task needs is one it starts itself. With the
  network on, the file `/etc/resolv.conf` leads to is bound back if it is in `/run` (systemd-resolved's).
- Each command has an IPC namespace of its own: System V shared memory, semaphores and queues, and POSIX
  message queues, don't last from one command to the next, and never reach another task's.
- The session's first process, whose root a command reaches through `/proc/1/root`, has the same empty
  folders and a `/dev` of its own.
- jig's file tools follow no link from the project into the machine's `/tmp`, `/run` or `/dev/shm`.

A task's `/tmp` now lies in its folder, on `dataDir`'s volume, and counts toward `maxTaskDiskBytes`
(the disk cap, below); its `/run` and `/dev/shm` are memory, which the cap doesn't see. Where bash or a folder on the service's `PATH` is in `/run` (NixOS keeps the
system's programs in `/run/current-system`), every command would fail to start, so the service doesn't
start, and says to set `local.isolation` to `"shared"`. What is left to share: the kernel; Unix sockets
at paths elsewhere (one in the service user's home, say), which would take seccomp to refuse; whatever
else the service's user can read; and the machine's loopback, for a task run with the network on. At its
start the service reads `/proc/net/unix` once and names up to ten sockets that take connections outside
those folders and the hidden paths: list their folders in `local.hiddenPaths`. macOS has none of this,
and `"isolation": "service"` is refused there: Seatbelt's profile allows by default, so rules for `/tmp`,
processes and `localhost` would be a claim nothing here could test, and one that fails to compile fails
every command. There the local runner stays for one tenant you trust.

Three things that went wrong on the way. The session's first process kept the machine's root, so with a
private `/tmp` in each command, `cat /proc/1/root/tmp/<file>` still read the machine's, `/dev/shm` and the
sockets in `/run` likewise: it now has its own. An empty `/tmp` for every command, the simple way, lost
what a command left there for the next, which build tools do. And binding the task's `$TMPDIR` at `/tmp`
whatever else was mounted there let a command make directories anywhere the service's user can:
bubblewrap makes a mount's place if it is missing, following links, with the machine's files under
`/oldroot`, so a link `../../oldroot/<folder>` left in `/tmp`, in the way of the next command's mount of
`dataDir`, had it make them in that folder. So the folder is bound there only where nothing else is
mounted in `/tmp`, and a hidden path there gets no mask; otherwise `/tmp` is empty for each command.

The workspace's clone is the service's own, outside the sandbox and on the machine's network, though the
tasks' commands have none: list the hosts tenants may clone from in `gitHosts` (above).

The service warns at the start of what the tasks' commands can still read and connect to (with
`local.isolation`, the Unix sockets by name), when the local
runner serves several tenants, when `dataDir` is in a temp folder (where a task's commands can write its
home, whose git config jig's own git reads outside the sandbox), and when `local.allowUnsandboxed` is set.
Then it says that a task whose jig can't make its sandbox runs its commands directly on the machine, or,
when there is no sandbox at all (`bubblewrap` missing, say), that every task's commands do. It also
warns when the config's folder or one of the checkouts above is `/`, `/etc`, `/usr` or the service user's
home directory: hiding it would break the tasks' commands, so keep the config in a folder of its own and
`dataDir` out of that checkout.

### The Docker runner

`"runner": "docker"` starts each task with the docker CLI (`docker` on the `PATH`, or the program and first
arguments in `docker.docker`). The task's folder is made as the local runner makes it and bound into the
container at `/task`, and the service reads the events file jig writes there:

```
docker run --rm --interactive --init --name jig-<task id> --label jig.task=<id> --label jig.tenant=<tenant> --user 10001:10001
    --cpus 1 --memory 2g --memory-swap 2g --pids-limit 512 --read-only --tmpfs /tmp:rw,nosuid,nodev,size=512m
    --mount type=bind,source=<dataDir>/tasks/<id>,target=/task --workdir /task/work
    --cap-drop ALL --security-opt no-new-privileges [--runtime runsc] --network jig-tasks
    --env HOME=/task/home --env JIG_HOME=/task/home/.jig --env NO_COLOR=1 --env ANTHROPIC_API_KEY
    <image> jig --no-sandbox --yes --model <model> ... --events /task/events.jsonl --stats /task/stats.json -C /task/work -
```

```json
"runner": "docker",
"docker": { "image": "jig-worker", "network": "jig-tasks", "runtime": "runsc", "cpus": 1, "memory": "2g", "pidsLimit": 512, "tmpSize": "512m" }
```

`image` (built from `deploy/Dockerfile.worker`) and `network` are needed; `runtime` (`runsc` for gVisor,
`kata` for Kata Containers) is left to the daemon's default without one; the limits default as above. The
token is passed by name, its value in the docker CLI's environment, which holds only `PATH`, `HOME` and
the `DOCKER_*` variables of the service's. jig runs with `--no-sandbox` in the container: bubblewrap would
need Docker's seccomp filter and `/proc` masks loosened, which would weaken the container, the wall that
matters here. So its commands can write anything in `/task`, the events included: the service reads those
files only where they are regular files, not links, a chunk at a time, and leaves out any line over 1 MiB
without holding it, so what a task writes there can make up its own events (what it costs is the
gateway's to count) but not fill the service's memory. A run whose events can't be read or stored is
stopped, and keeps its slot until it has ended. A cancel or the time limit is `docker kill --signal TERM`,
sent again each second until it reaches the container (one whose image is still being pulled doesn't
exist yet), then `docker kill` 5 seconds later, again each second until the run ends. A container a
crashed replica left is killed (`docker kill --signal KILL jig-<id>`) by the replica that ends its task, if
that replica's daemon runs it (a warm worker's too, renamed for its task, below); one on another daemon runs
until jig's own `--time-limit`.

The network must reach only the gateway and the service's internal listener: an internal network (`docker
network create --internal jig-tasks`) with the gateway and the service attached to it too (`docker network
connect jig-tasks <gateway>`, and the same for the service), so the tasks reach them by their names there (`"gatewayBaseUrl":
"http://gateway:8081/anthropic"`, `"internalBaseUrl": "http://api:8082"`) and nothing else. The tenants' API
is on that network too, but takes only tenants' keys, which no task holds.
The daemon binds the task folders by their path on its own machine, so a service in a container must have
`dataDir` at the same path as on the host. A service running as root gives each task folder to
`docker.user` (10001:10001, the image's `jig` user); one that doesn't must run as that user. The task
folders are on the host's disk with no quota of their own; the disk cap (below) stops a run whose folder
grows past `maxTaskDiskBytes`, but it is a check and not a quota. So still put `dataDir` on a file system
of its own: what gets past the cap then fills that one, not the database's or the host's.

### The disk cap

The local and Docker runners keep each task's folder on the service's machine, where nothing limits its
size. So while a task runs, the service measures its folder (`dataDir/tasks/<id>`, or the slot's
`pool_<hex>` on a warm worker: the workspace, jig's home, the events and `output.log`), and stops the run
once it takes more than `maxTaskDiskBytes`: SIGTERM, to jig's process group or to the container, and
SIGKILL 5 seconds later. The task ends as an `error` with stop `disk_limit` and the error `the task's folder
grew past maxTaskDiskBytes (<n> bytes), so the service stopped the run`; what it spent until then is
stored as for any run. A workspace that is past the cap by itself, or a clone stopped at it, ends the
task the same way before any run. The folder is then removed with the task, as any is, but for one in
which the task made a path longer than the system's longest (`PATH_MAX`): its removal fails with
`ENAMETOOLONG`, logged as a warning, and the folder stays until an operator removes it.

What is counted is the blocks each file and folder takes on the disk, so a sparse file counts for what it
holds, not its length. No link is followed and no other file system entered, and a file with several
names is counted once. The folder is measured every 5 seconds, from before the workspace is made (a clone
that goes past the cap is stopped too) until the run ends; after a walk that took long, the next waits ten
times as long as it took, and one folder is walked at a time across all the tasks, so a machine of big
trees is read by one walk, not by one for each task.

It is a check, not a quota, and these are its limits:

- A task can go past the cap by what the disk takes in the time between two checks and the 5 seconds
  between SIGTERM and SIGKILL. The room to leave for that is the operator's to judge.
- Not counted: a file written while it has no name (opened, then removed), `/tmp` and `/var/tmp` on the
  local runner without `local.isolation` (the machine's own, which tasks share; a task's `TMPDIR` is in
  its folder and is counted, as its `/tmp` and `/var/tmp` are under isolation), what a command writes to
  `/run` and `/dev/shm` under isolation (memory, each up to half the machine's, until the command's
  processes end),
  Docker's own log of the container, the folders `keepTaskDirs` keeps after their tasks, and a warm worker's
  folder while it waits for a task.
- A task that times the walk can move data round it, or make a tree it has to give up on. The cap is
  against tasks that run away, not hostile ones: for those, a file system with quotas, or the Kubernetes
  runner.
- A folder that can't be measured (a folder in it the service's user can't read, a path too long to name,
  over 1,000,000 files) on two checks in a row ends the task as an `error` that says so, as it can't be held
  to the cap. One such check may only have met a folder as it was made. A check before the start that
  fails for any other reason (an I/O error) ends the task as an `error` that says only that the folder
  couldn't be measured; the failure itself, which names paths in `dataDir`, is in the service's log.
- On a file system that compresses, the blocks are what is stored, so the cap undercounts what was written.

At its start the service warns when `dataDir`'s file system has less free than `concurrency` ×
`maxTaskDiskBytes`, what the tasks running at once may take: 17.2 GB with the defaults (4 tasks of 4 GiB),
34.4 GB with `deploy/service.docker.json`'s `concurrency` 8. It warns too when `maxTaskDiskBytes` is 0, and
in both says so if the SQLite database is on that file system: once it is full, the database's writes fail
(Scheduling, above). It starts all the same.

### The Kubernetes runner

`"runner": "kubernetes"` makes each task a `batch/v1` Job, through the API server with the service
account's token (read again at each request, as the kubelet renews it) and CA, from
`/var/run/secrets/kubernetes.io/serviceaccount/` unless `tokenFile`, `caFile`, `namespace` and `apiUrl`
say otherwise. The Job is named `jig-<task id>`; its pod runs once (`backoffLimit: 0`), as uid 10001 with
no privilege escalation, no capabilities, a read-only root, seccomp's `RuntimeDefault`, no service account
token and `runtimeClassName` if one is set (`gvisor`, with `deploy/k8s/runtimeclass.yaml`); the Job's
`activeDeadlineSeconds` is the task's time limit and `graceSeconds`, and `ttlSecondsAfterFinished` (600)
how long it stays after. The pod has `terminationGraceSeconds` (30, from 10 to 3600) between SIGTERM and
SIGKILL, and jig is given 5 s less to write its events at its end (`JIG_EVENTS_FLUSH_SECONDS`, below), so
the `end`, which alone says what the task cost, is in the log before the SIGKILL. The service waits for the
pod's end until a minute past the deadline and `terminationGraceSeconds`. A Secret the Job owns, so deleted
with it, holds the task's token, which jig gets as its key, and the prompt and workspace. A Secret holds at
most 1 MiB, so a task whose prompt and workspace, with the token, come to more is refused (an `error` that
says so) before a Job is made for it: keep `maxBodyBytes` at its default with this runner. The Job is
labelled with its task's id (`jig.dev/task`) and its tenant's (`jig.dev/tenant`); a tenant id that can't be
a label's value (over 63 characters, with characters other than letters, digits, `-`, `_` and `.`, or not
starting and ending with a letter or digit) is labelled `h-` and 40 hex digits of its SHA-256 instead, and
the id itself is in the Job's `jig.dev/tenant` annotation.

A POST of a Job or its Secret that the API server answers 429 (API Priority and Fairness, while a backlog
drains), 500, 502, 503 or 504, or that gets no answer in 30 s or a dropped connection, is asked again:
after 250 ms, doubling up to 5 s, or after the `Retry-After` of a 429 or 503 if that is longer (at most
10 s). Each retry is a warning in the log. No retry is made that would start 60 s or more after the first
POST, but the last one made can still take its own 30 s past that. None is made once the service is
stopping either. A POST that failed may still have made the object, so a 409 after a retry is taken as its
doing: the Job is read back and used only if it has the task's labels, and the Secret, which the service
may make but not read, is taken by its name. A 409 to the first POST, or any other refusal, fails the task
at once. If the Job can't be made after a retry, it is read back and deleted if it has the task's labels.
If its Secret can't be made, the Job is deleted. So no pod waits for a Secret until its deadline holding
what it requests. A warm worker's Job and Secret are made the same way.

```json
"runner": "kubernetes",
"kubernetes": { "image": "registry.example.com/jig-worker:0.1.0", "runtimeClassName": "gvisor",
  "resources": { "requests": { "cpu": "250m", "memory": "1Gi" }, "limits": { "cpu": "1", "memory": "2Gi", "ephemeral-storage": "4Gi" } } }
```

A pod's files are on its node, out of the service's reach (so `maxTaskDiskBytes` doesn't apply: the pod's
`ephemeral-storage` limit holds them), and the events come in its log: the pod runs
`node server/worker.ts`, which makes `HOME` and the workspace (writing the files, or cloning the repository there),
starts `jig --no-sandbox ... --events -` with the prompt on stdin, and after jig's events prints a line
with its exit code and `--stats`. The service follows the log (from the start again, without the events
it has, should the stream break, and any line over 1 MiB, which only the task's commands would write) until
it has read it all. Only a read that began after the container ended has the whole log, so one that began
before is read again, whatever its last line: the task's commands can write a line like the worker's too.
It takes the exit code from the pod, the stats from the worker's line at the end of that whole log, and a
reason from the Job: past its deadline the task is `stopped` (`time_limit`), out of memory an `error` that
says so, and a pod that never started (its image couldn't be pulled, or no node had room for it, say) an
`error` with the pod's reason or the scheduler's, at the deadline. A cancel deletes the Job with
`propagationPolicy: Background`, which takes its pod
and Secret with it, asked again every few seconds if the API server fails it. The Jobs a crashed replica
left are deleted the same way by the replica that ends their tasks, found by their `jig.dev/task` label (a
warm worker's Job too, once given its task), so the Role in `deploy/k8s/rbac.yaml` allows `list` on Jobs.
While a pod hasn't started, it is looked at less and less often, up to every 5 seconds. The log is read
only as fast as the events are stored, the rest waiting on the API server's side. Read again after the
kubelet rotated it (at 10 MiB by default), the log may lack events: a `notice` event in place of the first says which.

As on Docker, jig runs with `--no-sandbox`, the pod being the wall. Its commands run as the same user as
the worker, the pod's first process, so they can write the pod's log too and make up events, and one with
a higher `seq` than jig's hides jig's events after it, the `end` included. The task's status still comes
from the pod's exit code, and what it spends from the gateway; only the stop, usage and cost reported come
from the `end` event.

`deploy/k8s/networkpolicy.yaml` lets the task pods reach only the gateway, the service's internal listener
(`jig-api-internal`, on its own port) and the cluster's DNS, where the
cluster's network plugin enforces NetworkPolicy. A git workspace is cloned in the pod, so it needs its git
host allowed as well (the file has an example rule).

### Warm pools

A Docker or Kubernetes task waits for its container or pod to be made, scheduled and started, its image
pulled, before jig's first model call: seconds, or minutes under load. With a pool, each replica keeps
workers started ahead of tasks (`server/pool.ts`), and a task that finds one waiting starts at once:

```json
"docker": { "image": "jig-worker", "network": "jig-tasks", "pool": { "size": 4, "maxIdleSeconds": 600 } }
```

`size` (0, no pool, by default) is how many idle workers the replica keeps; `pool` goes in the
`kubernetes` block the same way. A worker is a container (`docker.worker`, `node
/opt/jig/server/worker.ts` by default, with `--pool <internalBaseUrl>`) or a Job made as a task's is, the
same image, user, limits, network and runtime (on Docker the worker's Node process stays in the container
as jig's parent, a few tens of MB of its memory limit that a cold task doesn't spend; on Kubernetes cold
pods run the worker too), with a ticket of its own in `JIG_POOL_TICKET`: 32 random bytes, which the
replica keeps only as their hash, with their expiry. The worker long-polls `POST /internal/pool/claim` on
the internal listener with the ticket as its Bearer, which spends it: a second use is 401, and an expired
ticket 410. When the scheduler starts a task and a worker waits, the task is given to it in the answer to
its claim, with what a cold start would have given it: the prompt, the workspace, the task's gateway token
and jig's arguments. On Docker the service makes the workspace in the
worker's own folder, bound at `/task` since the container started, and reads the events file there; on
Kubernetes the worker makes it, and the events come in the pod's log, its Job given the task's deadline
(from now) and labels with a merge patch (the Role in `deploy/k8s/rbac.yaml` allows `patch` on Jobs).
With none waiting the task starts cold, as before, and the pool is filled behind it. A miss is logged,
with the pool's idle workers, hits and misses so far; a worker that went away before it was given the
task counts as a miss too, its task starting cold. `size` is at most the replica's `concurrency`: a
replica never runs more tasks at once, so a worker past it would never be used.

A task run on a warm worker keeps some of the worker's names. On Docker the container `jig-pool_<hex>`, with
only the `jig.pool` label, is renamed `jig-<id>` (`docker rename`) once given the task, the name a cold one
would have, so a replica that ends the task after a crash finds it; if the rename fails, that is logged and
the task runs all the same. If `docker rename` doesn't return within 5 seconds, it may have renamed the
container anyway, so the replica's kills (a cancel, the time limit) try the old name and then the new. Its
folder stays `dataDir/tasks/pool_<hex>`. On Kubernetes the Job
`jig-pool-<hex>` is given the task's labels, while its pod keeps only `jig.dev/pool`. The service logs which
worker took each task ("the task runs on a warm worker", with the task, its tenant and the container and
folder, or the Job).

A worker runs one task and exits: none is used again, so no tenant's files, memory or processes meet
another's, and what tenants share is what cold tasks share, the image and the node. The worker takes the
ticket out of its environment before it starts jig; spent, it opens nothing anyway. A worker idle for
`maxIdleSeconds` is told so (410) and stopped, and another started in its place; one that exits before it
claims is started again after a pause that doubles, up to a minute, so an image that can't run doesn't
loop, and on Docker is logged with its exit code and the last line it wrote (a `pool.baseUrl` its
containers can't reach, such as the default `127.0.0.1` internal listener, shows there); on Kubernetes,
where only its claim says a worker is up, one that never claims is found at its `maxIdleSeconds`. A
service that stops stops its idle workers, and on Docker removes their folders (`dataDir/tasks/pool_<hex>`)
before it exits. A replica that crashes leaves them waiting on a connection that breaks, and they exit (an
idle Job's own deadline is `maxIdleSeconds` and a minute); their folders stay, as a running task's does,
since replicas may share `dataDir` and another's may be in use.

A worker claims from the replica that started it, which alone holds its ticket, on a connection both ends
send TCP keepalives on, so one whose other end's node died breaks rather than stays open. `pool.baseUrl`
is that replica's internal listener as its workers reach it, the service's `internalBaseUrl` by default; on
Kubernetes that is a Service in front of every replica, so each replica takes its pod's own address from
`JIG_POOL_BASE_URL`, which `deploy/k8s/api.yaml` sets (`http://$(POD_IP):8082`) and which takes the
config's place; an IPv6 address there is put in brackets.

## Events

`jig --events <file|->`, in a task given on the command line or stdin, writes the task's events as JSON
lines as it runs, one write each, so a crash loses at most the last: the contract between jig and
whatever runs it (here, the runners). Each line is `{"v": 1, "seq": n, "ts": "<ISO time>", "type": ...}`:

| type | fields |
|------|--------|
| `start` | `task`, `cwd`, `model`, `version`, `limits: {maxSteps, timeLimit}` |
| `step` | `step`, `usage: {input, cacheRead, cacheWrite, output}`, `cost` (priced as the end's calls are, below; null if neither model has a price) |
| `text` | `step`, `text`: each reply's text as a whole |
| `tool_call` | `step`, `id`, `name`, `description` (at most 4,000 characters, cut from the middle), `truncated` |
| `tool_result` | `step`, `id`, `isError`, `output` (at most 4,000 characters, cut from the middle), `truncated` |
| `notice` | `text`: what jig told the user |
| `call` | `for` (`wrap-up`, `compaction`, `subagent` or `review`), `step` (the main loop's step it came in, or the last before it, 0 before the first), `usage`, `cost`: a model call that isn't a step's, priced as a step's, so the steps' and the calls' add up to the end's |
| `approval_request` | `step`, `id` (`ap_1`, `ap_2`, ...), `tool`, `description` (at most 64,000 characters, cut from the middle), `truncated`: a tool call put to the approver (`--approve-via`'s service, or a library's `approve`) |
| `approval` | `id`, `decision` (`allow` or `deny`), `always` (true only where jig remembered it), `by`: `api` when answered, `timeout` when `--approval-timeout` passed first; none after a library's `approve` that rejects |
| `outputs` | `files`: with `--outputs`, once, just before the `end`: for each path `{path, text}`, `{path, base64}` for a file that isn't UTF-8 text, or `{path, problem}` with `missing`, `not_a_file`, `too_large` or `hidden` (see `outputs` under The API, above) |
| `end` | `stop`, `exitCode` (as the process exits), `steps`, `usage` and `cost` of every model call (each priced by the model its reply names, if that has a price, else by the one jig asked for; null if neither has), `seconds` |

Secrets are blanked out of every string, as `jig sessions export` does. With `-` the events are all that
goes to stdout: the terminal's output goes to stderr. What the pipe can't take while the reader is behind
waits in jig, in order, and jig goes on: a stopped reader holds the events, not jig, so a signal still ends
it. It holds 64 MiB at most, and drops later events (not the `end`; a smaller one past a dropped one may still fit), saying how many on stderr and, with room,
in a `notice` before the `end`. At its end, on every path a signal included, jig writes what it holds,
waiting while the reader takes some every 5 s, 60 s at most in all (a SIGTERM in it is acted on when it is
over; after a signal, 20 s, its commands killed first, a second signal ignored; otherwise Ctrl+C still ends
the wait at once; `JIG_EVENTS_FLUSH_SECONDS`, if set, lowers both, as the Kubernetes runner does to fit its
pods' `terminationGraceSeconds`), and otherwise gives up on the rest, saying how many events on stderr; the
last line it wrote may then be cut off, so a reader drops a last line without a newline. Once the reader
has closed the pipe, or a write jig tries again has failed, jig writes no more events and goes on with the
task. `/dev/stdout` is not `-`: jig opens it as a file, whose writes may wait for the reader.

`jig --approve-via <url>` asks for the tool calls the mode would ask about at a terminal over HTTP: after the
call's `approval_request` it polls `GET <url>/<id>?wait=25` with `Authorization: Bearer <its API key>` (a
task's gateway token) until a 200 gives `{"decision": "allow" | "deny", "always"?: boolean}`; a 204 is asked
again at once, any other status or a failed connection after 1, 2, 4 ... seconds, 10 at most, the first of
these for a call told in a `notice`. With no answer in `--approval-timeout` seconds (600) the call is
denied. It needs `--events`, and an address without credentials, a query or a fragment. Both event types
are additions to version 1: `v` stays 1. A task stopped while it waits (by `--time-limit`, a signal or a
cancel) writes no `approval`.

`jig --outputs <path>`, repeatable up to 20 times and only with `--events`, has jig write the `outputs`
event at every end it writes, a signal's included; the README's section on `--events` has its rules, which
are those above. It is an addition to version 1 too.

A program can also run a task in its own process with `runTask` (`src/lib.ts`, the README's "As a
library"), which hands it these events as objects, in the same order and with the same fields, and resolves
to the end's fields and the final reply's text; an `AbortSignal` stops it, and a callback answers the tool
calls the CLI would ask about. Several run at once in one process, each with its own jig directory and
commands' environment. The runners above still start jig as a process for each task.

## Model gateway

`server/gateway.ts` stands between jig and the provider. A task gets a token instead of an API key; the
gateway checks it, puts a real key from its pool in its place, and passes the request on and the reply
back. It is the service form of `eval/key_proxy.py`, which does the same for one key on Terminal-Bench.

```bash
export JIG_GATEWAY_SECRET=...            # shared with the task service, which signs the tokens
export ANTHROPIC_KEY_1=sk-ant-... ANTHROPIC_KEY_2=sk-ant-...
node server/gateway.ts --config gateway.json

# a task, as the task service runs it
ANTHROPIC_API_KEY=<the task's token> jig --model claude-opus-5-5 --base-url http://127.0.0.1:8081/anthropic "..."
```

```json
{
  "listen": { "host": "127.0.0.1", "port": 8081 },
  "metrics": { "port": 9091 },
  "upstream": { "baseUrl": "https://api.anthropic.com", "keyEnv": ["ANTHROPIC_KEY_1", "ANTHROPIC_KEY_2"] },
  "limits": {
    "concurrent": 64,
    "requestsPerMinute": 2000,
    "maxWaitMs": 30000,
    "tenantDefaults": { "requestsPerMinute": 60, "concurrent": 8 },
    "tenants": { "acme": { "requestsPerMinute": 600, "burst": 100, "concurrent": 32, "dailyUsd": 50, "monthlyUsd": 1000 } }
  },
  "adminTokenEnv": "JIG_GATEWAY_ADMIN_TOKEN"
}
```

`upstream.baseUrl` is the provider's Anthropic-compatible address (`https://api.deepseek.com/anthropic`
for DeepSeek, with `--model deepseek-...` and the token in `DEEPSEEK_API_KEY`), and `keyEnv` names the
environment variables that hold its keys. Only `upstream` (or `upstreams`, below: several providers to
fail over between) is required; `state` (below) lets several gateways run as one.

**Tokens.** A task's token is `"jgt1." + base64url(payload) + "." + base64url(HMAC-SHA256(secret,
"jgt1." + base64url(payload)))`, where the payload is `{"tenant": id, "task": id, "exp": <Unix seconds>,
"budgetUsd": <number or null>}` and the secret is `JIG_GATEWAY_SECRET`. `server/token.ts` mints and
verifies them. The gateway takes one in `x-api-key` or `Authorization: Bearer`, compares the signature in
constant time, and answers 401 to anything else, expired tokens included, without calling the provider.

**Routes.** `POST /anthropic/v1/messages` goes to the provider's `/v1/messages`, with the query as it came.
The body goes byte for byte, since prompt caching depends on it (but for its `model` where an upstream
calls the model by another id: `models`, below), and the headers as they came, but for the credentials
and `accept-encoding`: the gateway asks for the reply uncompressed, so it can read the usage in it.
A streamed reply comes back event by event as the provider sends it; if the provider breaks it off, the
gateway breaks off its own, so jig asks again at once. `GET /healthz` answers `ok`, without a token,
so keep the gateway's address inside the cluster; the metrics are on a listener of their own (below).
`GET /usage/<task>` gives what a task
spent, `{task, tenant, requests, usage, costUsd, unpriced, upstreams, budgetUsd}` (`upstreams`: the
replies counted, by the upstream that gave them), to that task's token (its tenant's task of that id), or
to the admin token (`adminTokenEnv`) with the tenant named, `/usage/<task>?tenant=<tenant>`, since a task id is only unique
within its tenant. `GET /usage?tenant=<id>&from=YYYY-MM-DD&to=YYYY-MM-DD`, to the admin token alone, gives a
tenant's spending by UTC day, for billing: `{tenant, from, to, days: [{day, requests, input, output,
cacheRead, cacheWrite, costUsd}], total}`, both days in, the days with nothing spent left out. A range is
366 days at most, and a day that isn't one (`2026-02-30`), or `from` after `to`, is a 400; days are kept
35 days (below), so an older one reads as nothing spent. On Kubernetes only the pods in the `jig`
namespace reach the gateway's port (`deploy/k8s/networkpolicy.yaml`), so a billing job runs there, or
gets a rule of its own in the `jig-gateway` policy.

**Limits.** Each tenant has a rate (`requestsPerMinute`, a token bucket refilled continuously, holding
`burst` requests, by default a minute's worth) and a number of requests in flight (`concurrent`, a
streamed reply counting until it ends); `tenants` sets them per tenant, `tenantDefaults` for the rest, and
the same fields at the top of `limits` hold for all tenants together, where `concurrent` is the most the
gateway sends upstream at once. Any left out is no limit. A request over a limit waits for its turn in a
queue that serves the tenants in turn, a request of each, so a tenant with a thousand requests waiting
delays another tenant's request by one slot at most. While there is room the gateway asks for several of
a tenant's slots at once (16 at most, see "What the gateway itself takes"), and of those it keeps back
the ones that another tenant's requests, come meanwhile, would have had in their turns: every other one,
while the other has requests waiting. With room left for those requests too the slots are the first
tenant's after all, one question to the state later, and with none they are given up to them. That is
so of the requests of all tenants in flight (`concurrent` at the top of `limits`). Of the rate for all
tenants (`requestsPerMinute` there) the requests already asked for keep what they took, as a token can't
be given back: the other's request then waits for the next one, 60/`requestsPerMinute` seconds, and has
it before any more of the first tenant's. After `maxWaitMs` (30 seconds by default) a waiting request gets 429 with
`retry-after`, and jig's SDK waits that long and tries again, twice at most.

**Quotas.** `dailyUsd` and `monthlyUsd`, in `tenantDefaults` or a tenant's own entry in `tenants` (not at
the top of `limits`, and above 0 where given), are the most a tenant may spend in a UTC day and in a UTC
month, across all its tasks. Before a request waits for its slot, the gateway reads what the tenant has
spent today and this month; at or past either quota it answers 402 (`billing_error`) at once, the
provider not called, with a message naming the quota, its amount, what is spent and when it resets
(00:00 UTC of the next day, or of the next month), and `retry-after` in seconds until then. jig's SDK
doesn't retry a 402, so the jig run ends with an error, as for a budget. The check is soft by the requests
already in flight: they finish and are counted when their replies end, so a tenant can go past a quota by
what they cost. A tenant with a quota may only use a priced model (400 otherwise), as a task with a budget.
A tenant named in `tenants` has only what its own entry sets: it takes nothing from `tenantDefaults`, its
quotas included.
Refusals are counted in `jig_gateway_refused_total` with `reason="quota"`. The task service checks the
same quotas when a task is posted, so a tenant past one has its new tasks refused before they queue; the
gateway's check, on every model call, is the hard limit on what a tenant spends.

**Keys.** The pool's keys are used in turn. A key the provider refuses (401 or 403) is not used again
until a restart (with `state`, below, until its mark in Redis is gone), and one it rate-limits (429)
rests for the reply's `retry-after` (30 seconds without one); either way the request goes again with
another usable key, once each. With none left the provider's 429 goes back to jig
as it came, and while every key rests the gateway answers 429 itself: it doesn't retry on its own, so a
rate limit doesn't become a storm. Server errors go back as they came, and jig's SDK retries them, until
`failover.failures` of them in a row open the upstream's circuit (below), with one upstream too: for
`openMs` the gateway then answers 503 (`overloaded_error`) itself, with a `retry-after`, and a provider that
can't be reached is a 503 too. With `upstreams`, both first go on to the next provider (below).

**Provider failover.** One provider is a single point of failure: when it is down or overloaded, every
task of every tenant fails at once, and jig's few retries help against a blip, not an outage. In place of
`upstream`, `upstreams` lists several, in the order a request tries them (giving both is an error):

```json
"upstreams": [
  { "name": "anthropic", "baseUrl": "https://api.anthropic.com", "keyEnv": ["ANTHROPIC_KEY_1", "ANTHROPIC_KEY_2"],
    "models": { "claude-opus-5-5": "claude-opus-5-5", "claude-sonnet-5-5": "claude-sonnet-5-5" } },
  { "name": "anthropic-eu", "baseUrl": "https://anthropic.eu.example.com", "keyEnv": ["ANTHROPIC_EU_KEY"],
    "models": { "claude-opus-5-5": "claude-opus-5-5", "claude-sonnet-5-5": "claude-sonnet-5-5" } },
  { "name": "deepseek", "baseUrl": "https://api.deepseek.com/anthropic", "keyEnv": ["DEEPSEEK_API_KEY"],
    "models": { "deepseek-flash": "deepseek-flash", "deepseek-v4-pro": "deepseek-v4-pro" } }
],
"failover": { "firstByteMs": 60000, "idleMs": 120000, "failures": 5, "openMs": 30000 }
```

`name` (`a-z`, `0-9` and `-`, 32 at most, each its own) is what the reply's `x-jig-upstream` header,
`/usage` and the metrics call it; `upstream` alone is one named `default`. An upstream with `models` serves
only those models, each under the provider's id (the request's `model` is changed to it, the rest of the
body is sent as it came); one without serves any model as it is. Here a Claude model goes to `anthropic`,
then, if that fails, to `anthropic-eu` (another Anthropic endpoint, with keys of its own), and never to
DeepSeek; a DeepSeek model goes to `deepseek` alone. A model no upstream serves gets 400
(`invalid_request_error`) without a provider being called.

A request goes on to the next upstream that serves its model when the one it tried can't be reached,
sends no reply's headers within `firstByteMs`, answers 500, 502, 503, 504 or 529, or rate-limits it (429)
with no key of its pool left to try, or has every key refused; all of these before any of a reply has
gone to jig. A reply that breaks off once it streams is jig's to retry, as with one upstream, since what
jig has seen can't be taken back; and a 400, 404, 413 or other 4xx goes back as it came, since a bad
request is bad everywhere. A reply that has started and then sends nothing for `idleMs` (120 seconds; a
stream's pings count) is broken off the same way, one upstream or several, so a provider that stalls on a
live connection can't hold the request and its slot for as long as jig would wait. The body is already
held in memory, so it can be sent again. When every
upstream fails, the last failed reply goes back as it came (a 429 with its `retry-after`), or 503
(`overloaded_error`) if none answered.

Each upstream has a circuit breaker, `upstream` alone too, each replica its own: `failures` failures in a
row (those that send a request on, but not a 429 or a pool with every key resting or refused, since a
rate-limited key rests for its own `retry-after` and no longer; a 400 that goes back to jig is the
upstream answering) open it, and for `openMs` it is passed over, no request reaching it. Then one request
at a time tries it; its reply closes the circuit (as does a late reply to a request sent before it
opened), its failure opens it for another `openMs`. With every upstream for a model open, the gateway
answers 503 at once, with a `retry-after` for when one may be tried. The gateway says on stderr when an
upstream is passed over and when it answers again.

Usage is priced by the model the reply names, or else the provider's id where `src/prices.ts` has a price
for it, or else the model jig asked for; budgets hold as with one upstream. A task with a budget, or a
tenant with a quota, may use a model with a price, or one that every upstream serving it maps to a
provider's id with a price (an alias such as `my-opus` for `claude-opus-5-5`), so no failover reaches an
upstream whose replies can't be priced.

**Metrics and logs.** With `"metrics": {"host": "127.0.0.1", "port": 9091}` (`host` defaults to
127.0.0.1), a second listener answers only `GET /metrics`, in Prometheus's text format, and `GET /healthz`;
without the block there is none, and the public port never serves metrics. Each replica counts its own:

| metric | labels | what |
|--------|--------|------|
| `jig_gateway_requests_total` | `tenant`, `upstream`, `status` | model calls by their final status (499 when jig went away first), and the upstream whose reply went back (`none` when none answered; `tenant` is `none` for a token that fails) |
| `jig_gateway_request_seconds` | `upstream` | histogram: from a call's arrival to its reply's end |
| `jig_gateway_first_byte_seconds` | `upstream` | histogram: from a call's arrival to the headers of the provider's reply passed back, a failed one passed back once every upstream failed included |
| `jig_gateway_queue_seconds` | `tenant` | histogram: how long a call waited for a slot under the limits, one turned away with 429 after `maxWaitMs` included |
| `jig_gateway_inflight` | `tenant` | gauge: calls let through whose reply is not over |
| `jig_gateway_waiting` | | gauge: calls waiting for a slot on this replica |
| `jig_gateway_tokens_total` | `tenant`, `kind` | tokens, `kind` being `input`, `output`, `cache_read` or `cache_write` |
| `jig_gateway_cost_usd_total` | `tenant` | what the priced replies cost |
| `jig_gateway_failovers_total` | `from`, `to`, `reason` | calls an upstream failed, `to` the next one tried (`none` with none left), `reason` one of `connect`, `timeout`, `status_<code>` or `keys`: a pool rate-limited out is `status_429` when the provider rate-limited the last key left to try, `keys` when every key was already resting or refused before the request went (or the provider refused the last one) |
| `jig_gateway_upstream_open` | `upstream` | gauge: 1 while its circuit is open or half-open |
| `jig_gateway_keys` | `upstream`, `state` | gauge: how many keys are `ok`, `resting` or `refused` |
| `jig_gateway_refused_total` | `tenant`, `reason` | calls the gateway turned away itself: `auth`, `budget`, `rate`, `concurrency` or `quota` |
| `jig_gateway_state_errors_total` | | reads and writes of Redis that failed, a scrape's own reads of the keys' standing included |
| `jig_gateway_state_late_releases_total` | `outcome` | slots given back to Redis late, after it could not be reached: `replayed` (given back once it answered), `expired` (the lease ended first) or `dropped` (more than 10,000 to remember) |

No label holds a key, a token, a prompt or a task. Every reply carries `x-request-id`: the client's, if it
sent one of 1 to 128 letters, digits, `_`, `.` and `-`, or else a new one. It isn't sent to the provider.
The gateway logs on stderr, as `jig gateway: ...` lines or, with `JIG_LOG_FORMAT=json`, one JSON object a
line; `JIG_LOG_LEVEL=debug` adds a line for each model call, with its `request`, `tenant`, `task`,
`upstream`, `status`, `ms`, `input` and `output` tokens, `cost`, and `upstream_request`, the provider's own
`request-id` for the reply. A slow or failed call is found by its task or
request id and followed to the provider; an error the gateway itself meets is logged at `error`, with its
request id.

**Usage and budgets.** The gateway reads each reply's usage as it passes (a whole reply's `usage`, or a
stream's `message_start` and `message_delta`), also of a stream jig left halfway, and adds it to the task's
and the tenant's totals, priced by `src/prices.ts`. A model without a price there counts its tokens but no
cost (`unpriced`). Spending is kept by tenant and task, so two tenants' tasks of the same id are two
tasks, and jig's reply ends only once it is counted. A task whose spending has reached its token's
`budgetUsd` gets 402 (`billing_error`) on its next request, which ends the jig run with an error (a budget
of 0 refuses the first); requests already in flight finish, so a task can go over by what they cost. A
task with a budget may only use a priced model: one without a price gets 400, since its spending couldn't
be counted against the budget. Each tenant's spending by UTC day and by UTC month is kept too, for quotas
and billing to read. Without `state`, all this is in the gateway's memory: a task is forgotten a day after
its token expires, a tenant's day 35 days after its last reply, its month 400 days after, and a restart
forgets everything.

**Several replicas.** With `state`, the gateway keeps its counts in Redis, so any number of replicas
behind one Service act as one gateway, and a restart forgets nothing:

```json
"state": { "redis": "redis://:password@redis:6379/0", "prefix": "jig:gw:", "leaseMs": 60000, "onStateError": "closed" }
```

`redis` is `redis://[[username]:password@]host:port[/db]` (`rediss://` for TLS); `server/redis.ts` is a
small client of its own, with no dependency. It must be a single Redis (a primary, with replicas for
failover if you like), not Redis Cluster or a managed Redis in cluster mode: each script works on several
keys, which a cluster refuses across slots, and `server/redis.ts` does not follow cluster redirects. Each check and change is one Lua script, run atomically by
Redis on its own clock. A tenant's and the global rate buckets and requests in flight hold across all
replicas; a request in flight is a lease that its gateway renews every `leaseMs`/3 while the reply goes
on, so the slots of a replica that died come back within `leaseMs` (60 seconds; 100 ms at least). The queue that takes the
tenants in turn is each replica's own, and asks Redis for a round's slots in one round trip: a replica that
gives back a slot says so on a Redis channel, and the others' waiting requests try again at once, and every
250 ms anyway. A task's spending is kept until a
week after its token expires, a tenant's day for 35 days and its month for 400 (a hash each,
`<prefix>day:<tenant>:<YYYY-MM-DD>` and `<prefix>month:<tenant>:<YYYY-MM>`, added to in the same script); a key the provider refused or rate-limited is
passed over by every replica (Redis has only a hash of it, never the key), a rate-limited one until its rest is
over, and a refused one for a day after it was last refused, restarts or not. Each key's mark is its own
Redis key, `<prefix>key:<id>`, `id` being the first 16 hex digits of the key's SHA-256. To have the
replicas try a key you put right before the day is over, delete its mark:
`redis-cli DEL "jig:gw:key:$(printf %s "$KEY" | sha256sum | cut -c1-16)"`. A replaced key has another
hash, so it is used at once. `prefix` (`jig:gw:`) starts every key, so gateways of different setups can
share a Redis.

When Redis can't be reached (a command waits 2 seconds at most), `onStateError` says what happens:
`closed`, the default, answers each request 503 with `retry-after: 1` (jig's SDK tries again), and the
spending of replies still in flight goes uncounted; `open` goes on with this replica's own limits and
counts until Redis is back, so for that while each replica holds a tenant to its limits alone, and budgets
and quotas count only what went through that replica during the outage: each replica starts from nothing,
so a task that had already spent its budget can spend it again on each replica, and what is spent while
Redis is down is never written to Redis, so it is missing from `/usage` and from the billing days once
Redis is back. Choose `open` only where availability matters more than holding budgets and billing exactly. Either way the gateway says so once on stderr and counts each failure in
`jig_gateway_state_errors_total`; once it says Redis is back, it gives back the slots it could not
meanwhile, counted in `jig_gateway_state_late_releases_total`.

A request that ends while Redis can't be reached can't give its slot back, and nothing renews it any more.
The replica remembers such slots (up to 10,000, each for `leaseMs` at most) and gives them back, a thousand
in a round, about a second after Redis answers again, rather than leave the tenant short of them on every
replica until their leases end. A slot Redis may have taken for a request whose answer was lost is given
back the same way, when Redis ran the request before the connection was lost. A Redis that accepts
connections but doesn't answer makes almost every refused admit count as owed, as each may have been run:
the list can then fill to its 10,000, and the real give-backs that come after are dropped, with one warning,
to expire with their leases. What this leaves:

- What a gateway owes when it stops, and what is over 10,000, expires with its lease; the list is each
  replica's own, in memory.
- A request Redis let through only after the gateway had given up on it holds its slot for one lease, and
  the rate token such a request took is not returned.
- With `open`, a waiting request whose slot is being given back goes by this replica's own limits until
  Redis has answered the give-back.
- Spending lost in an outage stays lost, and a reply that outlasts an outage longer than `leaseMs` loses
  its lease, as before.

### What the gateway itself takes

`node bench/gateway-load.ts` measures the gateway with no model behind it: each gateway a process of its
own, started as a deployment starts it, a stand-in provider in another that streams a reply as the Messages
API does, and the clients in a third. Every limit is set (rates, both concurrency caps, both quotas, a
budget on every other task), so each is checked on every call. It checks what it measures, and ends with
status 1 otherwise: every request's body reached the provider byte for byte with the pool's key, every
reply came back whole and byte for byte, each task's and tenant's spending is what the provider sent, the
provider never held more calls at once than the caps allow, and nothing is left in flight, in the gateways
or in Redis. The measured calls seldom reach a cap, so after them come bursts of twice each cap, of each
tenant alone and then of all, in which the provider must have held exactly the cap: more, and the cap is
not kept; fewer, and a slot was never given back. With `JIG_TEST_REDIS_URL` it measures the state in Redis
too, with one gateway and with two. On 4 cores (Node 22, Redis 7 on the same machine), 40 tasks of 4
tenants, 32 calls at a time:

| replies of 100 chunks over 250 ms, requests of 32 KB | no gateway | in memory | Redis | Redis, two gateways |
|---|---|---|---|---|
| calls a second (the streams allow 128) | 126 | 125 | 123 | 125 |
| to the first byte, p50 (p99) | 0.6 ms (5 ms) | 1.9 ms (23 ms) | 3.0 ms (30 ms) | 2.2 ms (21 ms) |
| to the reply's end, p50 (p99) | 251 ms (257 ms) | 253 ms (270 ms) | 255 ms (283 ms) | 254 ms (274 ms) |
| the gateways' CPU a call | | 3.9 ms | 4.3 ms | 4.4 ms |
| waiting for a slot, a call | | 0.9 ms | 1.8 ms | 1.4 ms |

| replies of one chunk at once, requests of 4 KB | no gateway | in memory | Redis | Redis, two gateways |
|---|---|---|---|---|
| calls a second | 10,900 | 3,400 | 2,300 | 2,900 |
| to the reply's end, p50 (p99) | 2 ms (13 ms) | 8 ms (29 ms) | 13 ms (30 ms) | 9 ms (33 ms) |
| the gateways' CPU a call | | 0.34 ms | 0.51 ms | 0.70 ms |
| waiting for a slot, a call | | 0 | 2.1 ms | 1.6 ms |

The second load is `CHUNKS=1 STREAM_MS=0 BODY_KB=4 REQUESTS=12000` (with fewer calls, a gateway still
warming up is much of what is measured); `REQUESTS`, `CLIENTS`, `TASKS`, `TENANTS` and the caps change it
too, and `GATEWAY_PROF=<dir>` writes each gateway's CPU profile. Each table is one run, with nothing else
at work on the machine; beside other work a run's calls a second and its times can be half of these, and
its CPU a call a fifth off, so the CPU a call is the number to compare. In the first load a tenant's cap (14 of the
32 calls at a time) is reached now and then, as the calls fall on the tenants by chance: that is its wait
for a slot in memory, where the second load has none.

How to read it. A small call costs the gateway about 0.4 ms of one core (0.5 ms with Redis: eight or nine
commands a call, each a write of its own), and then 30 to 40 microseconds for each chunk of the reply it
passes on. So a core passes 250 to 300 calls a second of 100 chunks each, or some 25,000 to 30,000 chunks
a second however many calls they belong to: a model that sends 50 chunks a second to each call keeps one
gateway busy with 500 to 600 calls in flight. The gateway is one thread, so past that it is replicas with
`state` that add room, not cores. Each run says how much of a core each process had meanwhile. On the
second load with Redis, three runs of one gateway and three of two, turn about: one gateway had 112%, 92%
and 94% of a core (its garbage collector's threads included) with the clients at 29% to 36% and the
provider at 16% to 20%, so it was the gateway that was measured, and it passed 2,121, 1,709 and 1,813
calls a second at 0.53, 0.54 and 0.52 ms of CPU a call. Two gateways passed 1,752, 2,058 and 2,089, no
more than one within what runs differ by, at 0.71, 0.68 and 0.71 ms a call: on 4 cores shared with Redis,
the clients, the provider and other work, each gateway got about two thirds of a core (62% to 74%), so
this machine does not show what a second replica adds on cores of its own. What the gateway adds to a call
that is not waiting for a slot is a millisecond or two before its first byte, and nothing that shows over
a reply of seconds.

Where the time goes, by the profile of the first load: 45% of a busy gateway's time is the kernel's, writing
each chunk to jig as it comes, one write a chunk; most of the rest is Node's HTTP and streams and the
garbage they leave. The gateway's own code is a tenth, and most of that is reading the usage out of the
stream (7%), which parses every event to find the two that carry it. With Redis, its commands are another
6%. None of these is worth giving up the reply passed on as it arrives for.

What did hold calls back was the queue with Redis. It asked for one slot at a time and waited for Redis's
answer before asking for the next, so a gateway let through one call for each turn of its event loop,
however much room the limits left: with calls arriving faster than that, every call waited in the queue,
and the asking again that each arrival and each reply's end set off cost CPU besides. Now a round asks for
a request of each tenant at once, in the order of the turns, and for twice as many as the last (16 of a
tenant at most) once a round has let through all it asked for, back to one at the first that must wait;
Redis answers in the order it is asked, so the slots go to the same requests as before, but for the
requests of another tenant that come while a round is with Redis: that round's slots were all let to the
first tenant, where one at a time only one would have been before the other's turn. So of a round's slots
the gateway keeps back those that such requests would have had in their turns (of 16, with one other
tenant, 8 at most), and the next round asks for those requests: each that finds no room for all tenants
has a slot given up for it (the give-back and the request sent together, so only another gateway's
request, or the tenant's own limit, can come between; the first tenant asks again after the other's
turn); while they are all let through and the other tenant has more waiting than a round asks for, the
slots stay kept back for those, for four rounds at most (a slot kept back is no request's, so nothing
renews its lease); and otherwise they go on to the first tenant's requests, a round trip
later than they would have.

Against the queue as it was when it asked for one slot at a time, with a
state that answers after 2 ms, 127 calls in flight allowed in all and 300 requests of one tenant, none
ending: another tenant's request that comes while the round that takes the last 16 slots is on its way
was left waiting for a reply's end by the rounds as they first were, and is now let through 7 ms after
it came (two round trips and the give-back), the first tenant holding 126; five such requests are all
let through, the first tenant holding 122; of 20 that come when the first tenant holds 95, 16 are, and
of 40 that come when it holds 63, 32, the first tenant holding 111 and 95: in each case what the queue
of one question at a time lets each hold (before this, 8 and 24 of the other's, the first tenant
holding 119 and 103). Over 300 such cases drawn at random with one other tenant, each tenant ends
within one slot of what that queue lets it hold (before: up to 8 off); with two other tenants that come
in the same round trip, 245 of 300 end the same and the rest within 3 slots, since a slot kept back
for a tenant that had no need of it goes back to the first tenant, not to the third. What it costs is
the round trip that a request waits whose slot is kept back while there is room, which only happens
with several tenants: on the second load with four tenants and one gateway, three runs before and three
after, turn about, the wait for a slot went from 2.9, 2.7 and 2.3 ms a call to 3.3, 3.4 and 3.1 ms, with
1,664, 1,815 and 1,997 calls a second before and 1,804, 1,731 and 1,847 after, and 0.72, 0.66 and
0.61 ms of CPU a call before and 0.67, 0.71 and 0.66 after; with one tenant nothing is kept back, and
nothing moved (1,831, 1,877 and 1,870 calls a second before, 1,910, 1,686 and 1,819 after).

The gain of asking for a round's slots at once is there while every request of a round is let through: with any tenant waiting at a limit the rounds are of one request of each tenant,
as before, and what follows is the best case, one tenant and no cap reached. In an outage of Redis with
`onStateError: "open"` every request of a round is a question that fails, so
`jig_gateway_state_errors_total` grows faster than it did. On the second load with one tenant and one
gateway (4,000 calls a run), three runs before and three after, turn about: 1,077, 1,122 and 1,081 calls
a second became 1,607, 1,698 and 1,542; the wait for a slot 23, 21 and 23 ms a call became 3.0, 2.9
and 3.1 ms; the gateway's CPU 1.02, 0.98 and 1.04 ms a call became 0.70, 0.72 and 0.73 ms. On the first
load with one tenant, where calls come at half of what a gateway carries, the wait went from 2.6, 2.5 and
1.9 ms a call to 1.3, 1.4 and 1.2 ms, and nothing else moved beyond what one run differs from the next.

Under failure. `CHAOS=1 node bench/gateway-load.ts` runs the first load through two gateways on a Redis of
its own (it starts `redis-server`, with nothing on disk; `JIG_TEST_REDIS_URL` is not used), the caps
under what the clients ask for (24 in all and 9 a tenant, for 32 clients) so that calls wait for slots
throughout, and `leaseMs` at 6 seconds. In turn it kills one gateway (SIGKILL) with replies in flight and
starts it again, stops Redis (SIGSTOP) for 3 seconds, longer than a command waits, and lets it go on, and
kills Redis and starts it again, empty. The clients do as jig does: a request that meets no gateway, or
a 503, is sent again twice at most, after the reply's `retry-after`, to the other gateway as a Service
would have it, and a reply that breaks off is asked for again, three times in all. It checks what this
manual says must hold, and ends with status 1 otherwise:

- A call is answered whole and byte for byte, or fails in its client's sight. A gateway that dies
  mid-reply never sends the end of its chunked reply, so the client has a connection that broke, not a
  short reply that ended; none of what ended as a whole reply differed from what the provider sent.
- Redis has of each task's and tenant's spending no less than the replies that ended whole at their
  clients while their gateway had its Redis, and no more than the provider sent whole. The replies a
  killed gateway was passing on are not counted by anyone, and broke off at their clients; what Redis
  had counted is gone with a Redis that restarts without a disk (below, under Deploying), and is counted
  from nothing after.
- The provider never holds more calls than the caps, but where they are documented to open: with
  `open`, each replica's own caps beside those of Redis while it can't be reached; and after a Redis
  that came back empty, the calls that were in flight then, which it no longer knows of, beside a cap's
  worth of new ones, until they end (twice the caps at most, for as long as a reply lasts).
- The killed gateway's slots are free about `leaseMs` after its death, a slot that a stall left taken
  within `leaseMs` of its end, and when the calls are over no slot is taken in Redis, no gateway has a
  call in flight or waiting, bursts of twice the caps reach exactly the caps, and no gateway has ended
  but the one that was killed.

Thirty runs with `closed` and fifteen with `open` (`ON_STATE_ERROR=open`), on the 4 cores above, the last
nine with nothing else at work there: all of it held, and no call was given up after jig's tries (947 to
1,185 calls a run). The gateway's death broke off 8 to 16 replies and left 2 to 15 requests without a
gateway for the 105 to 255 ms until the new one listened; the 8 to 16 slots it held (of the 24) were free
5.88 to 6.05 seconds after it died (a lease runs from its call's admission, and one that ran out is
swept when Redis is next asked for a slot), and until then the other gateway had the rest of the
room, the provider holding 24 calls and 9 of a tenant at most. Through the stall each gateway's
commands failed after 2 seconds; with `closed` 27 to 55 requests were answered 503 and went through on
a later try, the caps held, and each gateway gave back 10 to 24 slots late, none left to expire. Redis
ran what it had been sent once it went on: in the twenty-seven runs that looked for it, none of the replies
that ended meanwhile (91 to 98 a run with `closed`, 121 to 128 with `open`) was missing from its
counts, so "goes uncounted" above is what an outage can cost, and a stall that ends costs less. With
`open` the provider held up to 32 calls at once through the stall (all the clients there were) and 13
of a tenant. After Redis's restart, which took 12 to 25 ms, the provider held up to 32 calls and 13 of a
tenant for the quarter second the forgotten ones lasted, and Redis then counted every reply that ended
whole once the gateways had it back. What the runs did find was in the queue's change above, as first
written: a request asked for again under the id of a slot kept back was answered that it had the slot,
so two calls went on one, one call over the cap, in one run of fifteen and with no failure needed for
it; a slot kept back now has an id that no waiting request asks under.

## Several regions

One deployment is one region: tenants far from it wait on every request, its outage stops them all, and a
tenant whose data must stay in the EU can't be sure it does. So each region runs a whole stack of its own,
as above (the service's replicas, their Postgres, the gateway and its Redis, the runners), and a router,
`server/router.ts`, sends each tenant's requests to the region they belong in. In front of the routers,
which keep nothing, goes GeoDNS or a global load balancer, so a client reaches the nearest.

**Regions.** A service with `"region": "eu"` (1 to 16 lowercase letters and digits) gives its new tasks
ids that say so, `task_eu_<32 hex digits>`; one without makes `task_<32 hex digits>`, as before. Its `GET
/healthz` is `{"ok": true, "region": "eu"}` (`null` without one), a task's view has `region`, and a task
posted with `"region"` is made only if that is its own region: any other is 400, `this is region eu; post
to region us's service or through the router`. What is per region stays there: the database (tasks, their
events and approvals), the workspaces, the runners' containers and pods, and the gateway with its
spending and limits, which may itself fail over from one provider to another. No task's data is copied to
another region, by design: that is what keeps a tenant's data where it was put.

**The router.** `node server/router.ts --config router.json` (`deploy/router.json`):

```json
{
  "listen": { "host": "0.0.0.0", "port": 8090 },
  "metrics": { "host": "0.0.0.0", "port": 9182 },
  "regions": [{ "name": "eu", "url": "https://jig-eu.example.com" }, { "name": "us", "url": "https://jig-us.example.com" }],
  "tenants": [{ "id": "acme", "keys": ["<sha256 of its key>"], "home": "eu", "allowed": ["eu", "us"], "failover": true }],
  "health": { "intervalMs": 5000, "failures": 2 },
  "maxBodyBytes": 1048576
}
```

`regions` are the regions' services' public URLs, each named as that service's `region`. Each tenant has
the key hashes the regions have for it, its `home` region, the regions its tasks may be in (`allowed`, its
home alone by default) and `failover` (false). The router maps a request's key to its tenant (401, as a
service's, for one it doesn't know) and passes the request on, `Authorization` and all, so the region's
service still checks the key; of what a tenant sends, it reads only a new task's `region` (in a body of
`maxBodyBytes` at most, 1 MiB by default as a service's: set it to the largest any region takes, since the
router holds the body while it reads it). Every answer a region gave has `x-jig-region`, that region (the
router's own answers have none: its `/healthz`, and a 400, 401, 403, 404, 413, 500, 502 or 503; a 503 for a
region that is down names it in its body), and every answer has `x-request-id`, the client's if it sent one
(`^[\w.-]{1,128}$`) or a new one, which the region is sent too. A line the router logs about a task's id has
it as `task`; a client that leaves before its new task's body is read gets no answer, and isn't counted.

- `POST /v1/tasks` goes to the spec's `region` if it names one (400 if `region` isn't a region's name, 403
  if the tenant may not use it), else to the home. The body goes as it came.
- `/v1/tasks/<id>` and what is under it (events, cancel, approvals) go to the region in the id: 404 for a
  region the router doesn't know or the tenant may not use; an id without one goes to the home. A stream
  of events is passed on as it comes, and a client that leaves it closes the request to the region.
- `GET /v1/tasks`, `GET /v1/usage` and `GET /v1/limits` go to `?region=` (the home by default; given
  twice, a 400). The router takes `region` off before it passes the request on: sent straight to a
  region's service, `?region=` is an unknown parameter of the list and of the limits, a 400.
  `GET /v1/usage?region=all` asks every region the tenant may use and adds up their answers, the rows with
  the same day and model and the total, with `regions`, those that answered (502 if none did); it is JSON
  only. A client that leaves, or the router closing, ends those requests, and the client is neither
  answered nor counted.
- Anything else goes to the home.

**Health and failover.** The router asks each region's `/readyz` every `intervalMs`; one that fails
`failures` times in a row (no answer in 3 seconds, not 200, or another region's name) is down until it
answers again. So a region whose database is down is down, though its `/healthz` answers; its `/readyz`
waits 2 seconds at most for the database, so the router hears its 503 and logs why. A region whose
`/readyz` answers 404 or 401, a service from before it, is asked its `/healthz` instead, and the router
logs that once. While a tenant's home is down, a new task that names no region goes, if the tenant has
`failover`, to the first region in `regions` that is up and that it may use; otherwise, and for a task that
names the region that is down, it is 503 with the region and `retry-after`. A new task with an
`Idempotency-Key` is never failed over either: its key is known only in its home's store, so while the home
is down it is 503 with `retry-after`, failover or not, and is to be sent again as it was. Naming another
region on the retry makes it a new body in another store, which can make a second task beside the one the
home already made. The router's 502 (a region it couldn't reach) may follow a create that was made: with
a key, sending it again is safe. A task never fails over: it
runs where it was made, and while its region is down it can't be read, streamed, cancelled or deleted (503;
a `DELETE` goes to the region in the task's id, as its other requests do), since
its data is there alone; it is all there once the region is back. A tenant is placed by its `home`, where
its tasks and their data go unless it asks otherwise; one whose data must stay in a region gets that
region alone in `allowed`, and no failover.

`GET /healthz` is `{"ok": true, "regions": {"eu": true, "us": false}}`. With `metrics`, a listener of its
own (127.0.0.1 by default) serves `GET /metrics` and `GET /healthz` only: `jig_router_requests_total` by
region (empty for the router's own answers, `all` for usage added up), route and status, `jig_router_request_seconds` (to the
answer's headers) by region and route, `jig_router_region_up` by region, and `jig_router_failovers_total`
by `from` and `to`. The router keeps nothing between requests, so any number of replicas can run,
anywhere; `deploy/k8s/router.yaml` runs two, its metrics on port 9182 for Prometheus (`deploy/observability/`), with a
NetworkPolicy that lets only the monitoring namespace reach them.

## Deploying

`deploy/` has the images and the files to run them, to adapt rather than apply as they are:
`Dockerfile.worker`, the image tasks run in (jig, git, python3 and bubblewrap, as user 10001), and
`Dockerfile.server`, the service's and the gateway's (with the docker CLI). On one machine,
`deploy/docker-compose.yml` runs the service, with the host's docker socket and the Docker runner
(`deploy/service.docker.json`), and the gateway, on the internal `jig-tasks` network the tasks join; the
gateway's config is `deploy/gateway.json` (DeepSeek, its key in `DEEPSEEK_API_KEY`). On Kubernetes,
`deploy/k8s/` has the namespace, the service's and the gateway's Deployments and Services, the service's
account with a Role to run Jobs, the tasks' account with none, the NetworkPolicies (`networkpolicy.yaml`: what
the tasks may reach, and who may reach the service and the gateway), a gVisor RuntimeClass and
the service's config; the gateway's config (`jig-gateway-config`) is beside the service's, and the Secrets
(`jig-secrets` with `gateway-secret`, `jig-database` with `url`, the Postgres URL, and `jig-provider-keys`)
are yours to make. The service runs two replicas on that database, each ready (its readinessProbe, `GET
/readyz`, which waits 3 seconds for the answer) only while it reaches it, so the Service sends requests to
those that do; there is no liveness probe, as a restart wouldn't bring the database back. Each has 2 GiB of
memory at most and Node's heap held to 1.5 GiB (`NODE_OPTIONS`), which `maxStreams` streams of 4 MiB pages
fit in: raise them together. The gateway runs two replicas too, sharing the Redis in
`deploy/k8s/redis.yaml`, which has no disk of its own: its restart forgets the counts, as a lone gateway's
restart would. For spending that must last, use a managed Redis (not in cluster mode) instead, or give that
one a volume and `--appendonly yes`, and set its URL in the gateway's config. The Compose file runs one
gateway, with a Redis that keeps its data in a volume, so a restart of either forgets nothing.

Before `docker compose up`, put your tenants' key hashes (`printf %s "$KEY" | sha256sum`) in place of the
placeholder in `deploy/service.docker.json` (and in `deploy/router.json`, for the router): the service
refuses to start with it. Set its `gitHosts` to the hosts your tenants clone from: the service clones on
the host's network, not on `jig-tasks` (see Clones and gitHosts).

`node deploy/smoke-docker.ts` tries the Docker runner on a real Docker, from the repository's root, with the
gateway and the service in its own process and a fake model provider, so nothing is spent: it builds
`Dockerfile.worker`'s image (`BUILD=0` to use `IMAGE` as it is), and checks that a task runs in a container
and hands back its `outputs`, that a workspace cloned from a git repository is there with its history (the
image needs git, as `Dockerfile.worker`'s has), that an `Idempotency-Key` makes one task, that a warm worker takes a task, that
a folder past `maxTaskDiskBytes` stops its container as `disk_limit`, that an approval asked from inside a
container is answered through the API, that a cancel kills the container, that a `DELETE` purges, and that
no container or folder of a task is left. It exits 0 only if all of them passed.

### What the service itself takes

`node bench/service-load.ts` measures the service with nothing run: its API, its store and its scheduler under
many tasks at once, the runs a stand-in that writes 20 events over 200 ms and ends (no jig, no container, no
model), with a follower on one task's stream in ten. It is the ceiling adding workers can't pass. With
`JIG_TEST_POSTGRES_URL` it measures Postgres too, with one replica and with two. On 4 cores with a local
SSD (Node 22, Postgres 16 on the same machine, its `fsync` on), the service, the two replicas and the 32
clients all in one process, 2,000 tasks, 64 running at a time (`concurrency` is the replicas' together):

| | SQLite | Postgres | Postgres, two replicas |
|---|---|---|---|
| tasks made a second, none running (p99) | 1,840 (121 ms) | 950 (99 ms) | 1,210 (45 ms) |
| tasks made a second while the others run (p99) | 1,730 (109 ms) | 870 (61 ms) | 690 (81 ms) |
| tasks run to their end a second | 267 | 252 | 242 |
| events stored a second | 5,300 | 5,000 | 4,800 |
| `GET /v1/tasks/:id` a second (p99) | 2,900 (22 ms) | 2,700 (22 ms) | 2,600 (17 ms) |
| a list of 100 a second (p99) | 1,020 (44 ms) | 1,090 (38 ms) | 1,180 (31 ms) |

(Each number is the median of three runs of the code as it is now, on that machine with nothing else at
work; the befores and afters told below were measured as each change was made, some of them beside other
work, and are to be read against each other.)

Every task succeeded and every followed stream had each of its events once, in order, then `done`. The two
replicas share the one process here, and so one core, with the clients: the measure says what a core of the
service does, some 200 to 260 tasks of 20 events a second. A real task's jig makes a few model calls of seconds
each, so the service is far from what holds a deployment back: the model, then the runner's containers, are.

The events were most of that work. Each was a commit of its own: on SQLite a write the event loop waits
for (0.2 ms on that SSD), and on Postgres a statement on one of the pool's ten connections, where with its
`fsync` on the events waited for a connection more than for the disk. Now the events that come in one turn
of the event loop (SQLite), or while the statement before is being written (Postgres), are committed
together, and each is stored for its run only once that commit is made, so nothing is told of an event the
disk doesn't have; one run alone commits each event by itself, as before. On Postgres an event the database
refuses is written again alone with the rest of its batch, so it fails alone. That took the same load from
107 to 176 tasks a second on SQLite, and from 88 to 175 on Postgres.

On SQLite a task's own writes were the commits left: of the 9,200 one such measure made, 4,000 were the
creates (2,000 with nothing running, 2,000 beside the runs), 2,060 the claims, 2,000 the ends and 1,070 the
events' (40,000 events, some 37 to a commit); the leases' renewals, the heartbeats and the rest were 40.
Now a create, a claim, an end and a cancel of a queued task are committed with whatever else is written in
the same turn of the event loop, the events too, in one transaction that holds SQLite's write lock from its
first write to its commit, and each is answered only once that commit is made: a `201` is of a task the
disk has. Each write sees what those before it in the turn wrote, so the queue's cap, the quotas and an
`Idempotency-Key` hold among them as they did one at a time; a write the database refuses is undone alone
(a savepoint) and fails alone. If the transaction itself is lost (a write that finds the disk full undoes
all of it, and a commit may fail), each of its writes is made again in a commit of its own and answered
with what it did then, so the one that doesn't fit fails alone there too; only when another process holds
the write lock past the five seconds a write waits for it do all the writes of the turn fail together. One
write alone is a commit of its own, as before, and so are the writes of two processes on one file, one
process's after the other's. The same measure makes 4,100 commits. Measured three times
before, then three times after, beside other work on that machine: tasks made with none running went from 795, 763 and 837 a second to 1,234, 1,277 and
1,278; made beside the runs, from 803, 735 and 747 to 1,380, 1,188 and 1,190; run to their end, from 216,
202 and 206 to 236, 225 and 228 (more on a busier machine, where more writes share a turn). The runs gain
least because their events come a few to a turn, spread over the 200 ms: the turns are many, each still
ends in a commit (0.8 ms with a turn's events in it), and those 4,100 commits are a quarter of what the
process does. Holding a turn's writes back for the next ones would join more of them, at the price of
every answer waiting that long; the service doesn't.

What replicas add is `node bench/service-replicas.ts`'s to say (it needs `JIG_TEST_POSTGRES_URL`): each
replica is a process of its own there, with the same stand-in runs, on the one Postgres, and the 32 clients
are a process too, posting to the replicas in turn and following one task in ten through another replica
than the one it was posted to. `concurrency` is 192 whatever the number of replicas, as it is the cap of
all of them together, so every column is the same load; the tasks are one tenant's, or 8 tenants' that may
each run 36 at once. On the same 4 cores, which Postgres, the replicas and the clients share (so read the
columns against each other, not as the most a machine does), the medians of three runs:

| | 1 replica | 2 replicas | 3 replicas |
|---|---|---|---|
| one tenant: tasks made a second (p99) | 621 (99 ms) | 565 (117 ms) | 566 (109 ms) |
| one tenant: tasks run to their end a second | 453 | 462 | 442 |
| 8 tenants: tasks made a second (p99) | 1,341 (73 ms) | 1,298 (66 ms) | 1,253 (65 ms) |
| 8 tenants: tasks run to their end a second | 460 | 408 | 448 |
| 8 tenants: events stored a second | 9,200 | 8,200 | 9,000 |
| 8 tenants: each replica's CPU, of one core | 58% | 33% | 29% |

In every run each task succeeded, was started once, by one replica, and has its 20 events and one row in
the usage ledger; the followed streams had each event once, in order, then `done`; and by the runners' own
clocks never more than 192 ran at once over the replicas, nor more than 36 of a tenant's (with three
replicas it reached 185 to 190, and 36). The script prints those checks, each replica's CPU, and the most queries that waited for a
connection of its pool at once; `STORE_TIMES=1` adds what each of the store's calls took, and
`PROFILE=<dir>` has each replica write a CPU profile.

So replicas don't add to what the service itself does: two or three run what one does, each with less of
its core. A replica isn't what is short. Its CPU profile is half idle, waiting for the database, and what
the rate hangs on is in the database they share, where `pg_stat_activity`, read every 20 ms through a run
of 3 replicas and 8 tenants, shows what waits:

- A tenant's creates are made one at a time, under its lock, so that its caps are counted with the insert
  (Quotas and usage), and each is a commit of its own, made under the lock: the one that holds it is at
  work, six times in ten on its commit (`WALWrite`, `WALSync`), and behind it wait one more of the
  tenant's from each replica, in the database, and the rest in their replicas (Several replicas, above).
  So one tenant's creates go at the rate of commits made one after another, and no faster as replicas are
  added (621 a second to 566), with more of the others' commits ahead of each in the log; 8 tenants' go on
  side by side.
- Postgres commits the transactions that announce something (`NOTIFY`: every batch of events, every task's
  end) one at a time, behind a lock on its queue of notices (`Lock:object` in `pg_stat_activity`): 3
  connections wait for it on average, more than for anything else, and 1 or 2 more for the log to reach
  the disk, which each of those commits waits for in its turn. A run's events are written one after
  another, so what a commit takes is what a run takes, and with a fixed number running, what the service
  does. Announcing less would not shorten that wait: it is for the commit, one to a batch of events
  whatever the batch announces, and a batch has no notice to spare, as no two of its events are one
  task's (of 40,000 events in each of six such runs, none shared its batch with another of its task).
  The same load with one notice for a task's events in a batch, tried three times beside three as it is,
  had 3.2, 3.0 and 2.3 connections waiting there against 3.1, 3.4 and 2.7, and ended as many tasks.
- A claim is one task and one commit under the claims' lock, which all replicas share, and a replica makes
  one at a time. With `concurrency` at 600 (and 4,000 tasks) no more than 230 ever ran at once, with tasks
  queued all the while, and 250 to 380 a second ended, by one replica or by three: the rate the claims
  went at.
- The pool's 10 connections are all in use during the creates (some 15 to 25 queries waited for one at once, on
  one replica), but a pool of 40 (`POOL=40`) ran no more: what a query waits for is behind the connection.

Replicas are for surviving the loss of one, and for the room their machines give the runs (the local
runner's jigs, a Docker daemon's containers); a deployment whose tasks make model calls of seconds each is
far under these rates.

Claims held the replicas back more before. A claim was a transaction made a statement at a time (the lock,
the count, the update, the commit), so the claims' lock was held through three of its replica's turns to
read a reply, and a replica that is storing its runs' events is slow to take its turn: with 3 replicas, of
the three connections claiming, 1.5 on average were waiting for the lock while the one holding it sat idle
two thirds of the time, waiting for its replica, and about 100 tasks ran at once of the 192 allowed. Now
the lock and the claim are sent together and the database commits without waiting for the replica (Several
replicas, above): 185 run at once, and the same load, run before and after three times each, went from 224
tasks a second to 283 with one replica and 8 tenants, 224 to 276 with two and 201 to 277 with three (with
one tenant, whose creates take most of the pool: 172 to 182, 153 to 188 and 194 to 215).

A tenant's creates held each other back the same way. A create was a transaction made a statement at a
time under the tenant's lock (the lock, the look for an `Idempotency-Key`, a count for each cap, the
insert, the key's insert, the commit), and the lock was held through each of its replica's turns to read a
reply: with 3 replicas and one tenant, some 25 of the 30 connections waited for the lock while the one
holding it sat idle in its transaction half to three quarters of the time, waiting for its replica; with
8 tenants 4 waited, and 5 or 6 more sat idle holding a lock each. Now a create is sent as one batch, as a claim
is, and the database commits it without waiting for the replica: the lock, a statement that frees the key
if it has run out or its task is gone, and one statement that looks for the key, counts the caps that are
set, inserts the task if the key made none and the tenant is under each cap, and records the key. No
connection sits idle in a create any more. The same load, before and after by turns, three times each
beside other work: one tenant's tasks made a second went from 423, 307 and 462 to 701, 689 and 607 with
one replica, from 373, 361 and 394 to 533, 490 and 471 with two, and from 333, 316 and 301 to 433, 414
and 396 with three. 8 tenants' waited less for each other before, and gained less or nothing the runs
can tell: 1,307, 1,015 and 1,169 to 1,232, 1,123 and 1,067 with one replica, 842, 847 and 853 to 856, 973
and 1,189 with two, 764, 661 and 566 to 690, 868 and 1,044 with three.
Creates take less of a replica's pool since, too: two of a tenant's are in the database at a time, and
those of all the tenants leave two connections alone (Several replicas, above, and the next section for
what it was made for). The scheduler's and the streams' queries then wait less for a connection behind the
creates, and a burst of creates is made more slowly while the tasks that are running end sooner. The
tables above are with it. The same load with the creates' turns and without, three times each, in turn,
with nothing else at work on the machine; the medians:

| | 1 replica | 2 replicas | 3 replicas |
|---|---|---|---|
| one tenant: tasks made a second, without and with | 927 and 621 | 742 and 565 | 551 and 566 |
| one tenant: tasks run to their end a second | 405 and 453 | 380 and 462 | 403 and 442 |
| one tenant: most queries waiting for a connection, of a replica | 36 and 16 | 22 and 12 | 16 and 7 |
| 8 tenants: tasks made a second | 1,547 and 1,341 | 1,294 and 1,298 | 1,128 and 1,253 |
| 8 tenants: tasks run to their end a second | 466 and 460 | 441 and 408 | 419 and 448 |

### What the replicas keep while they die

`node bench/service-chaos.ts` runs the same replicas, as processes with stand-in runs on one Postgres, under
a steady load while things are done to them, and then checks what must still be true. It needs
`JIG_TEST_POSTGRES_URL` with a superuser's login: the replicas log in as a role it makes for the run and
drops after, which is how their connections are told from every other session's on the server (the
service's connections all carry the same `application_name`, and a session's `search_path` can't be read
from another). Three replicas with `leaseSeconds` 3, `concurrency` 24 and 8 tenants that may each run 5 at
once get 36 creates a second for some 45 seconds, a quarter of them the first tenant's, so tasks queue.
Each create has an `Idempotency-Key` and is made again with it through the next replica after a 5xx, a
dropped connection or two seconds without an answer; two keys in nine are sent again on purpose, with the
same body and with another. One task in three is followed through another replica than the one it was
posted to, and a stream that is cut, or silent for three seconds, is asked for again from the next replica
with `Last-Event-ID`. One task in three is cancelled, half of those at once and half of them half a run
later. Meanwhile, in turn, some five seconds apart: one replica is killed (SIGKILL) and another started;
one is frozen for two leases (SIGSTOP, then SIGCONT), in the middle of a create, holding a tenant's lock on
its new tasks, if it can be caught there within 12 seconds (it could while a create was a transaction
made a statement at a time; sent together, as it is now, none of 8 runs caught one); every connection the replicas hold to the
database is closed (`pg_terminate_backend`), once and then five times 150 ms apart; and one is sent SIGTERM
while it runs tasks, and another started in its place.

What it checks, and exits with 1 and each failure's task and times otherwise:

- Every task a create was answered with is in the store, and an `Idempotency-Key` made one task, whatever
  was tried again; a key sent again got its task's id with 200, or 422 with another body.
- Every task ended, and nothing is left queued or running. One ended `succeeded`, `cancelled` only if a
  cancel was asked for, or `error` with the scheduler's own text: that its replica stopped renewing its
  lease, only for tasks of the replica that was killed or frozen, or whose claim or outcome met a cut of the
  connections; that the service stopped while it ran, only for those of the replica sent SIGTERM, after
  it was sent; or with the store's own error, only for a run whose writes failed through a cut for half a
  lease.
- No task was started twice, by one replica or two, and the replica that ran it is the one the store says
  held it. A replica that lost its lease on a task stored nothing after another had ended it: no outcome,
  and no event, by each replica's own record of when it asked its store to keep them.
- A task's events have each seq once and none missing; a task that succeeded has all 20. A followed stream
  gave, over all its reconnects, each stored event once and in order, then `done` with the task's status.
- The usage ledger has one row for each ended task, with its status and what its run spent, and each
  tenant's `GET /v1/usage` and `GET /v1/limits`, read through two replicas, come to what a count of its
  tasks does.
- A cancel answered 200 was of a task that never ran; a run whose cancel was answered 202 didn't go on to
  succeed more than a round of renewals and a second later.
- The caps, by the runners' own clocks: what is promised is a count in the store, so a run counts from its
  runner's start to its end, or to when the store ended its task if that came first (a killed replica's
  runs, and a frozen one's, whose slots are others' from then on), and never more than 24 of those were open
  at once, nor more than 5 of a tenant's. A frozen replica's runs do go on beside the tasks that took their
  slots, until it wakes and stops them: counted to their own ends, up to 39 ran at once and 10 of a
  tenant's, and each was stopped within 10 ms of the replica waking (the check allows a lease).
- No replica exited but as it was told to (the killed one by its signal, the others with 0), and none wrote
  anything but its log's lines. Each one's `jig_service_store_errors_total` and
  `jig_service_lease_errors_total` are printed: up to 9 writes of a replica's tried again around the cuts,
  one or two given up on (a run's events aren't tried again while it is being stopped), and a round of
  renewals that failed (in the one run whose logs were read for it, a round whose connection was cut).

What it found, in 3 runs of 3 before the changes below and none of 14 after (11 as above, 3 with
`leaseSeconds` 2):

- The frozen replica, awake again, went on with runs whose tasks the others had ended, until its next round
  of renewals found it held them no longer, and their events of those few milliseconds were stored: 2 to 16
  events a run (six runs), on tasks that had ended, and in some of the runs streams had said `done` without
  them. The store now keeps no event or approval for a task that has ended, a replica whose run's event
  is refused stops the run there, and the end of a task whose lease ran out waits for a write of its events that is
  under way, as that write waits for it (Scheduling, above).
- When the replica froze in the middle of a create, that tenant's creates through the other replicas, and
  its clients' retries of them, waited for the tenant's lock on a connection each, and soon held all ten
  of a replica's pool: its round of renewals waited for a connection too, and its own tasks, of every
  tenant, were ended as a gone replica's (8 of them, in the one run of the three that caught the replica
  there). Now creates wait their turn in the replica and leave it two connections (Several replicas,
  above); and since a create is sent to the database together, a frozen replica holds no tenant's lock
  at all. Either change alone was enough for the script: 6 runs without the turns and 2 with them, both
  with creates sent together, held every check.

Nothing else failed: no cut of the connections lost a task or ended one, and neither a kill nor a SIGTERM
left anything behind.

### Database size and upgrades

Deleting tasks' content (`DELETE /v1/tasks/:id`, `retentionDays`) frees space inside the database, not on
the disk. SQLite reuses the freed pages for new tasks and its file doesn't shrink: the service runs no
`VACUUM` and sets no `auto_vacuum`. To shrink it, stop the service and run `sqlite3 jig.db VACUUM`, with
free disk for a second copy. A purged task leaves about half a kilobyte (its row and its ledger row; typical,
not a bound). Postgres relies on autovacuum, which makes the dead rows' space reusable without giving it
back.

The service changes its schema as it starts. Adding `purged` to `tasks` is quick, but its index is built
under a lock that holds writes to `tasks` for the build. Before upgrading a large Postgres, make both by
hand, which the upgrade then finds and leaves:

```sql
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS purged timestamptz;
CREATE INDEX CONCURRENTLY IF NOT EXISTS tasks_unpurged ON tasks (ended) WHERE purged IS NULL AND ended IS NOT NULL;
SELECT indisvalid FROM pg_index WHERE indexrelid = 'tasks_unpurged'::regclass;
```

Adding `outputs` to `tasks` (schema 10, SQLite's 11) changes the catalog alone: a nullable column with no
default, no row rewritten and no index. It takes the table's lock for a moment, as any `ALTER TABLE` does,
so it waits behind a long transaction on `tasks`. Replicas of the version before go on inserting and ending
tasks beside it (they name their columns); what they miss is said under Several replicas and Deleting a
task. A task's outputs add up to 768 KiB to its row (more as JSON), until it is purged.

A concurrent build that failed leaves an index that isn't valid (`indisvalid` false), which `IF NOT EXISTS`
takes as there: drop it (`DROP INDEX CONCURRENTLY tasks_unpurged`) and build it again before the upgrade.

### Trying it on kind

`deploy/kind.sh` runs `deploy/k8s` on a [kind](https://kind.sigs.k8s.io) cluster on your machine (docker,
kind and kubectl needed): it makes the cluster, with Calico, which enforces the NetworkPolicies, builds the
two images and loads them, applies `deploy/k8s` as it is, then the Secrets it leaves to you, a Postgres,
and a fake model provider the gateway calls in place of DeepSeek, so no task reaches a model API or spends
anything; it points the router at the service, posts a task through it (the fake provider has `run: <a
command>` run in bash), prints its events and the file it handed back, and shows what a pod labelled as a task's reaches. `deploy/kind.sh
down` deletes the cluster. `SERVICE='{"kubernetes": {"pool": {"size": 1}}}'` adds to the service's config,
and `BUILD=0` keeps the images there are. kind's own network plugin needs the kernel's nft queue for
NetworkPolicy, which some kernels lack, hence Calico; and the cluster has containerd keep the pods'
`oom_score_adj` no lower than its own, as root may not lower it on some machines.

On such a cluster (Kubernetes 1.32, with kind 0.27 and Calico 3.29) the tasks ran as Jobs with their events
streamed, asked for approvals at the internal listener, were cancelled and stopped at their time limits
and Jobs' deadlines, took warm workers, and outlived a replica killed mid-task, whose Jobs the other
deleted; a tenant whose id has a space was labelled with its hash, the API server took a Secret of 1 MiB and
refused one byte more, as the runner's check has it, and a log of 30 MB, rotated by the kubelet on the way,
was read to its end. Later (kind 0.27, Kubernetes 1.32) a task handed back its `outputs` from its pod (a
file's text, and `not_a_file` for a named pipe and for a link to `/etc/passwd`), an `Idempotency-Key` was
replayed through the router, and a `DELETE` purged a task. A task's pod reached the gateway, the internal listener and DNS, and nothing else; the
metrics ports answered only the `monitoring` namespace, and Redis only the gateway. The fake API server in
the tests didn't show two things. The kubelet ends a log's stream a moment before the pod's status says the
container has ended, so a log followed while its container ran is read again once it has ended: only a read
begun after that is taken as whole (above). And a pod no node had room for has no container to say why it
waits, so now the scheduler's reason is the task's error.
