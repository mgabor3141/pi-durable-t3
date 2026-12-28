# Automations

Automations are durable deterministic programs: each step is a **codemode** or **bash** tool call, and the step's JSON
result decides whether the engine should wake the model. They are installed by `T3Attachment.automations()` (also add
`@earendil-works/pi-codemode` to the install, a peer since codemode steps use its sandbox). T3 Workflows are still
refused; this is our own, smaller engine.

## Files

Set `workflowsDir` (an absolute path in the execution environment; claw uses `/home/agent/automations`). Each automation
is a folder with `automation.json` plus optional script files:

```
/home/agent/automations/dependency-report/
  automation.json
  check.js
```

```json
{
  "name": "dependency-report",
  "version": 1,
  "enabled": true,
  "project": "my-project",
  "start": "check",
  "triggers": [{ "type": "every", "every": "1 day" }],
  "steps": [
    { "name": "check", "tool": "codemode", "file": "check.js", "timeoutMs": "30s", "retries": 1, "retryDelayMs": "5s" },
    { "name": "finish", "tool": "bash", "command": "printf '%s\\n' '{\"skip\":\"done\"}'" }
  ]
}
```

- `name` is unique and used in URLs; `version` is informational (runs snapshot the whole definition at start, so edits
  never change a live run).
- `project` is a project id or its folder; step `cwd` follows it unless the manifest's `cwd` or a step's `cwd` overrides.
  A new-thread wake needs a registered project (or `wake.project`).
- Step `name` is unique; `tool` is `"codemode"` (with `source` or `file`) or `"bash"` (with `command` or `file`). Script
  files must be inside the automation folder. Durations such as `"30s"`, `"5 minutes"` or a number of milliseconds are
  accepted where a duration is expected.
- Triggers: `{ "type": "every", "every": "1 hour" }`, `{ "type": "daily", "time": "09:00", "weekdays": [1,2,3,4,5] }`
  (0 is Sunday) and `{ "type": "webhook", "name": "incoming", "secret": "…" }`. Manual runs are always available.
  A webhook with a secret checks `x-hub-signature-256: sha256=<hex>` by default (`signatureHeader`, `signaturePrefix`
  change that); deliveries with `X-GitHub-Delivery`, `Idempotency-Key`, `X-Idempotency-Key` or `Webhook-Id` are
  deduplicated for 7 days.

## Step result

A step returns (codemode: the object it returns; bash: one JSON object on stdout, logs on stderr) a JSON object:

```json
{
  "state": { "cursor": "…" },
  "wake": {
    "prompt": "Fix the outdated dependencies",
    "threadId": "optional existing thread",
    "project": "optional project id for a new thread",
    "title": "optional new thread title",
    "await": true,
    "model": "provider/model",
    "mode": "queue"
  },
  "wait": { "signal": "ci", "timeout": "2 hours" },
  "next": "verify",
  "skip": "nothing outdated"
}
```

- Only recognized keys control the engine; extra keys stay in the object passed as `previous` to the next step.
- No `wake` → no model call. `skip` ends the run as skipped (and cannot be combined with `wake`, `wait` or `next`).
- `wake.prompt` is required. `threadId` continues an existing thread (default mode `queue`; `start`/`steer` possible);
  without it, a new thread is launched in `wake.project` or the manifest's project, using `wake.model` or the project's
  default model (`project`, `title` and `model` belong to a new thread; `mode` belongs to continuing `threadId`).
  `await: true` waits for the model run to settle and passes the outcome to the next step:
  `{ status, threadId, messageId, answer?, error? }` (statuses such as `completed`, `failed`, `cancelled`, `steered`,
  `timed_out`). A message queued behind a busy thread waits for its own run; a steered message settles without its own
  answer. Without `await`, the wake is fire-and-forget and the run continues with `model` absent.
- `wait` sleeps durably; with `signal`, it wakes on `automation_signal` (`signal(runId, name, value)`); with `timeout`,
  it wakes after that duration. The next step gets `wait`: `{ status: "signal", name, value }` or `{ status: "timed_out" }`.
- `next` names the next step; absent ends the run as completed. A wake/wait runs before `next`.
- `state` replaces the automation's durable state (stored in pi-durable session storage with a version). State writes
  compare the run's snapshot version with the stored one; overlapping runs that both change state fail the later run with
  a `state changed by another run` error instead of overwriting each other. If a codemode script calls
  `store("state", value)` and does not return `state`, that value is used.
- Failed steps retry per `retries`/`retryDelayMs`; after retries they end the run failed. An invalid envelope or a
  nonzero bash exit is a failed step (and can retry).

## Script context and tools

Every step receives the same JSON context (codemode has top-level variables; bash reads the same JSON from the file at
`$CLAW_AUTOMATION_CONTEXT`, with short `CLAW_AUTOMATION`, `CLAW_AUTOMATION_RUN_ID`, `CLAW_AUTOMATION_STEP`,
`CLAW_AUTOMATION_OCCURRENCE` and `CLAW_AUTOMATION_CWD` variables beside it):

- `input`: the trigger's payload (`manual` input, scheduled `{ scheduledAt }`, webhook `{ method, path, query, headers, body }`)
- `trigger`: `{ type: "manual" | "every" | "daily" | "webhook", payload: input }`
- `state`, `previous` (the last step's raw result), `model` (awaited wake outcome or null), `wait` (wait outcome or null)
- `runId`, `automation`, `step`, `occurrence`

Codemode steps get `tools.bash({ command, cwd?, timeout? })` (returns `{ output, exitCode, truncated? }`, keeping up to 1 MiB of output and marking omitted middle output with an omission marker; `truncated` says whether output was omitted),
`tools.read({ path })`, `tools.write({ path, content })` and `tools.listDir({ path })`. Relative paths are in the
step's folder. They have no model tools; a script cannot call the model except by returning `wake`.
Bash stdout is parsed as one JSON object; empty stdout means `{}`. No model is reachable from deterministic steps.

## Durability and operations

- Each run is a pi-durable background task in a hidden internal conversation. Step results, state, waits and signals
  checkpoint in pi-durable storage; `runtime.sleepUntil` and pi-durable signals hold no process. A crash reruns only
  the unfinished step; side effects in a step should be idempotent (key them by `runId`/occurrence). The bridge
  reconciles framework-faulted/restart-limit-ended tasks into failed/aborted run records on load.
- An awaited wake is watched from outside the task (same run-outcome machinery scheduled tasks use) and delivered back
  as a pi-durable signal; it survives bridge restarts while the watch remains stored. A failed delivery keeps the watch
  for a retry rather than dropping the awake result; wake watchers retry in-process before leaving it stored.
- Runs are kept in the recent-500 run list; manual-key idempotency works while the keyed run is still in that list.
- `automation_list` shows definitions and file errors; `automation_run` runs with optional input and idempotency key;
  `automation_show` shows one run; `automation_list_runs` lists recent runs; `automation_cancel` aborts a run, stops an
  active codemode/bash step through its abort signal, and stops an active model thread it woke (awaited or
  fire-and-forget); `automation_signal` delivers a wait signal; `automation_hooks` lists webhook paths.
- Webhook paths are `/api/automation-hooks/<automation>/<hook>/<token>`; `webhookOrigin` turns them into full URLs.
  Token check, signature check, replay dedupe and run creation happen in one commit; replay keys expire and are pruned
  on every valid delivery. Bodies over 1 MiB are refused. Sensitive headers (`cookie`, `authorization`,
  `proxy-authorization`, `x-api-key` and signature headers) are left out of the step's `input.headers`; the raw body
  stays. A bash step's large trigger/state context is in its temp JSON file, not env vars.

## What v1 leaves out

- No human `ask` cards, child workflow `invoke`/`start`/`runs`, concurrency pools, tags/subjects, T3 Workflow UI,
  issue/PR polling (use webhook deliveries or a deterministic `gh`/`curl` script), or structured model returns.
- One wake per step; `wake` waits at most 24 hours. Runs advance while the harness/bridge that started them is online.
- Webhooks have no per-hook flood rate limit yet (only the body cap, token, signature and replay dedupe).
- Automation definitions are host-run code; treat editing/enabling them like editing a shell script. The step tool
  catalog is deliberately deterministic (bash/file only); a host can restrict `workflowsDir` permissions further.
