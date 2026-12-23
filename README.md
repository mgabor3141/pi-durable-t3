# pi-durable-t3

Use [T3 Code](https://github.com/pingdotgg/t3code) as the frontend for a
[pi-durable](https://github.com/earendil-works/pi) agent. Your agent shows up in T3's desktop or web app as
one more computer, with its projects, threads and models. Experimental. Unofficial; not affiliated with T3
Tools or Earendil.

https://github.com/user-attachments/assets/250218eb-9a15-4f99-aa00-cf3c1e75d38e

Turns are durable: kill the host mid-turn, start it again, and the turn finishes.

## What you get

pi-durable-t3 is the bridge between a pi-durable Harness and T3 Code. It gives your agent:

- **A real T3 Code front end** — projects, threads, model and thinking pickers, the sidebar, search, the Usage
  page, and Connections (pairing links, paired devices, revoking).
- **Durable turns and a live timeline** — prompts, steering, queued follow-ups, compaction, undo/redo and step
  rewind, `/tree`, crash resume, scheduled tasks (interval, fixed time, one-time, webhook), and threads that start
  and drive other threads with T3's subagent cards.
- **T3's workspace surface through your ExecutionEnv** — file browse, edit, save, quick-open and content search,
  signed asset previews for images, HTML and PDFs. Git and terminals are intentionally absent: the agent works in
  real folders with `bash`.
- **Optional T3 features** — approval, secret and question cards; inline HTML pages (`html_render`, `html_preview`);
  T3's Browser panel when `preview` is configured; notifications (`notifyUser`); remote-access metadata
  (`remoteAccess`); your own slash commands and `/host/` routes.
- **Extensions for your Harness registry** — queued commands, prompt-processing status, message context, request
  priority, plain tool results, thread tools, HTML tools, secrets, questions, automations and more.
- **Durable automations** (`t3.automations()`) — deterministic codemode/bash steps whose JSON result decides whether
  to wake a model thread, with schedules, webhooks, waits/signals, durable state and retries. See
  [`docs/automations.md`](docs/automations.md).

The complete, call-by-call support matrix and its deliberate differences from T3 are in
[`docs/capabilities.md`](docs/capabilities.md).

## Quick start with the example agent

From a checkout:

```sh
pnpm install
pnpm setup:t3     # fetch T3 at the pinned version: its contracts and its web app
pnpm start        # an example coding agent on 127.0.0.1:3774, serving T3's web app
pnpm start pair   # print a single-use pairing link
```

Open the pairing link in a browser: it signs the browser in and opens T3 with the agent as "This machine". To use
T3's desktop app instead, add an environment there (Settings → Environments) and paste the same link.

The example is [`examples/coding-agent/`](examples/coding-agent/): pi-durable's coding-agent recipe with the bridge
attached. Its README covers configuration and files. **It runs `bash` as your user, with no approvals.**

## Install the library

Installing from git builds the package on your machine (it fetches T3's web app with curl 7.71 or newer, then
bundles), so pnpm 10 needs it allowlisted first, in your `pnpm-workspace.yaml` (or `package.json`'s `pnpm` field):

```yaml
onlyBuiltDependencies:
  - "@mgabor3141/pi-durable-t3"
```

```sh
pnpm add github:mgabor3141/pi-durable-t3 @earendil-works/chord @earendil-works/pi-ai @earendil-works/pi-durable @earendil-works/pi-codemode
```

Append `#v<version>` to pin a release tag. npm builds git dependencies by default; npm 12 also needs `--allow-git=root`.
Node `>=22.19.0` is required; the pi packages are `^1.11.0` peers (including `@earendil-works/pi-codemode`, used by automation steps). T3's web app (release **v0.1.17**) ships in
the package and the bridge serves it. Production-image install and build details are in
[`docs/api.md`](docs/api.md#install-details).

## Attach it to your own agent

The bridge is a library: you build the pi-durable Harness (storage, tools, extensions, models), and the bridge
serves T3's wire over it.

```ts
import { attachT3, mintPairingCode } from "@mgabor3141/pi-durable-t3";

const t3 = await attachT3(harness, {
	models,         // the models T3's picker lists
	env,            // REQUIRED: ExecutionEnv T3 reads, writes and runs in; its cwd is the path root
	stateDir,       // bridge state: t3-settings.json, auth.json, uploads/, pairing store
	attachmentsDir, // optional: path in env where sent images and files live
	pastedSecretFilesDir, // optional: path in env (ending secrets/files) for T3 0.1.17's composer-pasted secrets
	dictation,      // optional: { endpoint, apiKey?, model?, name? } — offer this host as T3's dictation destination
	workflowsDir,   // optional: path in env for automation manifests and codemode/bash steps
	scratchDir,     // optional: path in env where "No project" threads run
	listen,         // optional: { host, port }; default 127.0.0.1:3774
});

harness.resume();                        // yours to call, after attaching
const { code } = mintPairingCode(stateDir); // from anywhere, e.g. a CLI
await t3.closed;                         // the server stopped on its own
await t3.close();
```

- Set the Harness's `settings.steeringMode` to `"all"`: every steer that waits reaches the model at the run's next
  boundary, together, as T3's providers take steers.
- `env` is required: T3's file panel, project picker, project roots, Scratch folders and scripts use it, and its
  `cwd` is the root of every absolute path in the protocol. `stateDir` stays on the host and holds bridge state only.
- `stateDir` belongs to the bridge (one host per directory) and pairs with the Harness's storage, so back up and
  move them together. **Back up `durable.db` before the first start on a newer pi**: a schema bump can make the old
  pi refuse it.
- Optional hooks include `titleThread` (generated thread titles and "Regenerate title"), `messageContext`
  (recalled context for a message), `preview` (T3's Browser panel), `remoteAccess`, `notifyUser`, `commands`,
  `routes`, `updates` and `hostPressure`. Install the extensions you need — for example `t3.queuedCommands()`,
  `t3.promptProcessing()`, `t3.plainResults(registry)`, `t3.requestPriority()`, `t3.messageContext(hook)`,
  `t3.threadTools()`, `t3.htmlTools()`, `t3.secretRequests(sink)`, `t3.askUser()` and `t3.automations()`.

See [`docs/api.md`](docs/api.md#attach-it-to-your-own-agent) for the full options, hook shapes and public API.

## Security

- The bridge listens on loopback by default. Every call except the public descriptor and pairing needs a credential
  from pairing: a bearer token or the web app's same-origin session cookie.
- Browsers on other origins may call only if listed in `corsOrigins` (default: T3's desktop app). Pairing a web app
  served elsewhere grants its pages whatever the paired person can do here. What the agent may do is the Harness's
  business, not the bridge's.
- The bridge runs no Tailscale. To reach it from elsewhere, run your own route (reverse proxy, `tailscale serve`,
  or a tailnet node) and advertise it with `remoteAccess`: paired clients get the HTTPS URL and the SSH host used by
  "Open in VS Code" and file links.

## Known limitations

- T3 shows only threads created through T3, not conversations started by other code on the same Harness.
- In T3's desktop app the agent is a second computer: its first-run wizard lists only Codex and Claude, and
  Settings → Sharing & access starts on the desktop's own machine (pick the agent under "Showing access for").
- Stop answers within a second and shows "Stopping", but there is no Force stop: a run ends when its tool calls
  return. A tool that does not listen for the abort keeps the banner up until it returns.
- Attachments are kept in `attachmentsDir` forever (including a deleted thread's); without `attachmentsDir` the host
  takes no attachments.
- Usage counts each thread's current history: tokens spent on turns later undone drop out; costs come from pi (cache
  savings show $0.00, free models show "Unpriced").
- Search has no index: each query reads every thread.
- Scheduled-task worktree workspaces are refused on a Git repository (pick "Use the project checkout"); elsewhere
  they are stored as the project root.
- A page left open across a host restart may land on the browser's "site can't be reached" screen; reload it and the
  thread comes back as it was.

More differences and refusals — including snooze/limit settings, proxy pairing limits, and the update advisory — are
in [`docs/capabilities.md`](docs/capabilities.md).

## Documentation

| Document | What it covers |
|---|---|
| [`docs/api.md`](docs/api.md) | Installation details, attachment options, public API, tests and releasing |
| [`docs/capabilities.md`](docs/capabilities.md) | Every T3 capability implemented or refused, and deliberate differences |
| [`docs/automations.md`](docs/automations.md) | Automations: manifests, codemode/bash step results, wakes, waits, triggers and tools |
| [`docs/design.md`](docs/design.md) | Design decisions and invariants |
| [`docs/state.md`](docs/state.md) | What owns which state |
| [`examples/coding-agent/README.md`](examples/coding-agent/README.md) | A complete agent to copy and configure |

## Development

```sh
pnpm test        # serial: starts real hosts and SQLite stores; no credentials, no network
pnpm typecheck
pnpm smoke       # T3's web app in Chromium: pairing, prompts, undo, crash resume, projects, Connections
FACET_PORT=5070 dev/pack-proof.sh   # packed tarball and git install, each outside the repo, in a browser
```

Keep `fileParallelism: false` in `vitest.config.ts` unless your host has headroom. Transfer budgets, benchmarks,
live-model runs and releasing are in [`docs/api.md#tests`](docs/api.md#tests). Releasing pins/versions uses
[`.agents/skills/bump-pins`](.agents/skills/bump-pins/SKILL.md).

## License

MIT, see `LICENSE`. T3 Code is MIT (T3 Tools Inc.): the package bundles T3's contracts, replicates parts of its
server, and ships T3's built web app unmodified (`web/`); the notice is `THIRD_PARTY_LICENSES`. `pnpm setup:t3`
fetches both (it is part of `prepare`, so `pnpm install` in a checkout does it). The bundle also carries the npm
packages of the Markdown parser T3's shared code uses (`unified`, `remark-parse`, `remark-gfm` and theirs, all MIT);
the build adds each one's license to `THIRD_PARTY_LICENSES`.
