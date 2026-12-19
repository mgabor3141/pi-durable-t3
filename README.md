# pi-durable-t3

Use [T3 Code](https://github.com/pingdotgg/t3code) as the frontend for a
[pi-durable](https://github.com/earendil-works/pi) agent. Your agent shows up in T3's desktop or web app as
one more computer, with its projects, threads and models. Experimental. Unofficial; not affiliated with T3
Tools or Earendil.

https://github.com/user-attachments/assets/250218eb-9a15-4f99-aa00-cf3c1e75d38e

Turns are durable: kill the host mid-turn, start it again, and the turn finishes.

## Install

Installing from git builds the package on your machine (it fetches T3's web app with curl 7.71 or newer, then
bundles), so pnpm 10 needs it allowlisted first, in your `pnpm-workspace.yaml` (or `package.json`'s `pnpm` field):

```yaml
onlyBuiltDependencies:
  - "@mgabor3141/pi-durable-t3"
```

```sh
pnpm add github:mgabor3141/pi-durable-t3 @earendil-works/chord @earendil-works/pi-ai @earendil-works/pi-durable
```

Append `#v<version>` to pin a release tag. npm builds git dependencies by default; npm 12 also needs
`--allow-git=root` (supported since npm 11.10).

The build on install needs the package's own devDependencies, so `pnpm install --prod` fails on a fresh git install
(`tsdown: command not found`). For a production image, install once without `--prod`, then run `pnpm install --prod`.
That reuses the built package from the store and drops the dev tools. Once published, `pnpm add
@mgabor3141/pi-durable-t3` needs neither.

The pi packages are `^1.10.0` peers. T3's web app (release **v0.1.16**) ships in the package, and the bridge serves
it. Node `>=22.19.0`. The public API is [listed below](#public-api); how to use it is
[here](#attach-it-to-your-own-agent). For a
whole agent to start from, copy the [example agent](examples/coding-agent/#use-it-as-a-template).

## Try it (contributors: from a checkout)

```sh
pnpm install
pnpm setup:t3     # fetch T3 at the pinned version: its contracts and its web app
pnpm start        # an example coding agent on 127.0.0.1:3774, serving T3's web app
pnpm start pair   # a single-use pairing link
```

Open the link in a browser: it signs the browser in and opens T3 with the agent as "This machine". To use T3's
desktop app instead, add an environment there (Settings → Environments) and paste the same link.

The agent is [`examples/coding-agent/`](examples/coding-agent/): pi-durable's coding-agent recipe with the
bridge attached. Its README covers config and files. **It runs `bash` as your user, with no
approvals.**

## Attach it to your own agent

The bridge is a library. You build the pi-durable Harness (storage, tools, extensions, models); the bridge
serves T3's wire over it.

```ts
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { attachT3, mintPairingCode } from "@mgabor3141/pi-durable-t3";

const t3 = await attachT3(harness, {
	models,        // the models T3's picker lists
	env,           // REQUIRED: the ExecutionEnv T3 reads, writes and runs in; its cwd is the path root
	stateDir,      // the bridge's own files: t3-settings.json, auth.json, uploads/ (attachments not yet sent)
	attachmentsDir, // optional: absolute path in `env` where sent images and files live; omit to take no attachments
	webApp,        // optional: another built T3 web app folder to serve at `/` (default: the one in the package), or false to serve none
	scratchDir,    // optional: absolute path in `env` where "No project" threads run; omit to turn it off
	listen,        // optional: { host, port }, default 127.0.0.1:3774
	remoteAccess,  // optional: { current, subscribe } — a route you run (own tailnet node, SSH relay), advertised to T3
	titleThread,   // optional: generate thread titles (below); absent = the first message seeds the title, no regenerate
	webhookOrigin, // optional: () => "https://host", where a webhook's sender reaches this host: the URL a webhook task shows
	preview,       // optional: { cdpUrl, token?, userAgent?, initScript? } or { source, userAgent?, initScript? } for T3's Browser panel; absent = preview.* stays unsupported
	rpcLog,        // optional: { onSuccess, onFailure, onStubbed } per-call debug sink for the T3 wire
	// optional: context, label, corsOrigins, tokenTtlSeconds, log, maxRetries, updates, promptUpdateTitle, postedText, hostPressure, routes, commands (below)
});
await t3.setTitle(threadId, "Release notes");   // a user rename: durable, cancels a pending generation
harness.resume();                            // yours to call, after attaching
const { code } = mintPairingCode(stateDir);  // from anywhere, e.g. a CLI; the running host accepts it
await t3.closed;                             // the server stopped on its own
await t3.close();
```

- Set the Harness's `settings.steeringMode` to `"all"`: every steer that waits reaches the model at the run's next boundary, together, as T3's providers take steers. pi-durable's default places one a boundary.
- `env` is required: T3's file panel, project picker, project roots, Scratch folders and scripts use it. Its `cwd` is the root of every absolute path in the protocol. There is no harness-filesystem fallback. `stateDir` stays on the host: it holds bridge state, not workspace files.
- `preview` points at a Chromium CDP endpoint (Browserless, or any Chromium speaking the same protocol) and turns on T3's server browser: `preview.*`, `subscribePreviewEvents`, `/api/preview-stream/ws` and the `serverBrowser` capability. The bridge owns the tab bookkeeping and the screencast; the browser process lives outside the bridge. Without it, the preview calls are refused. A host that keeps its own connection to the browser passes it as `source` (`PreviewBrowserSource`: the browser, the context to open tabs in, and optionally `adoptPage` and `restart`) instead of `cdpUrl`: the preview then opens its tabs in that context, hands each page to `adoptPage` before its first navigation, and never closes the browser or the context; a crashed tab, or an agent page that would not open, asks `restart`, and the host decides whether the browser needs it. All preview tabs share the browser's own context, so what they keep (cookies, localStorage, cache) is the browser profile's and lasts as long as it does: mount a profile directory in the browser (Browserless) to keep it across restarts. `userAgent` and `initScript` (optional) set the identity every tab presents. With preview, `T3Attachment.previewBrowser.open(conversationId, url)` returns the Playwright page of a newly revealed preview tab for that conversation's thread, so an agent's browser tools can drive the exact page T3 streams; `undefined` means the conversation is not a thread head and the caller should use a private browser.
- `rpcLog` is the low-noise way to see what T3 is calling. `onSuccess` fires for a request handler that succeeds or a stream that opens, `onFailure` carries the method, kind, duration and error message, and `onStubbed` names a method this host does not implement (every invocation, with the refusal reason). Callback exceptions are caught and logged as warnings, so a debug sink never breaks a call.
- `attachT3` resolves once it is listening and rejects if it can't bind.
- It throws `ConfigError`, naming the file, if a file in `stateDir` doesn't parse.
- The bridge reads no config file of its own; the example maps its `config.toml` onto these options.
- `stateDir` belongs to the bridge, one host per directory. It pairs with the Harness's storage (threads
  point at its project ids), so back up and move the two together.
- Upgrading pi is one way, and a backup is the only way back: a newer pi rewrites `durable.db` (a schema bump, or a
  conversation's `pi.live` at a newer version the first time it writes it) and the older version then refuses what it
  finds. pi 1.8.0 does this: the first open moves `durable.db` to schema 3, and 1.7.0 then refuses it ("SQLite schema
  version 3 is newer than supported version 2"). Back it up before the first start on 1.8.0.
- Thread titles follow T3: the first message seeds the title, then the bridge asks your `titleThread` hook for a
  better one (once that message is committed, not after the reply) and again on "Regenerate title". You get the
  thread's head, the entry to title from, the project's title (for the model to leave out), a side chat's starting
  entry (`after`: title from what follows it), and a signal that aborts when a rename or newer request supersedes you (or the host closes); a
  late answer is ignored. Return `undefined` (or "New thread") to keep the title; a throw is a failure, and T3 shows its
  last line. The hook owns its timeout: until it settles, the thread shows "Regenerating…". The example's hook is
  [`examples/coding-agent/src/title.ts`](examples/coding-agent/src/title.ts): one tool-less completion on the
  thread's model, over the conversation's text trimmed to T3's budget.

  ```ts
  titleThread: async ({ conversationId, at, reason, previousTitle, signal }) => {
  	const conversation = await harness.conversation(conversationId, ctx);
  	const { messages } = await conversation!.context(ctx, { at });   // not a fork: no tools, nothing runs
  	// Text only (tool calls and results would need tools declared), within a budget, as one user message.
  	const prompt = `${titleContext(messages)}\n\n${ask(reason, previousTitle)}`;
  	const reply = await models.completeSimple(model, { systemPrompt: "Title only, at most 6 words.", messages: [{ role: "user", content: prompt, timestamp: Date.now() }] }, { signal });
  	return textOf(reply);
  },
  ```
- The bridge decides nothing about the agent: T3 picks the model and thinking level, the Harness says which
  models exist. Why, and the rest of the design: [`docs/design.md`](docs/design.md). Who owns which state:
  [`docs/state.md`](docs/state.md).

## Security

The bridge listens on loopback by default. Like T3, it checks no `Host` header: every call except the public
descriptor and pairing needs a credential from pairing — a bearer token, or the web app's same-origin session
cookie. Browsers on other origins may call only if listed in `corsOrigins` (default: T3's desktop app,
`[DESKTOP_APP_ORIGIN]`). A web app served elsewhere that you list pairs like any other client, and whoever serves its
pages can then do in this host what the person who paired it can. What the agent may do is the Harness's business,
not the bridge's.

The bridge runs no Tailscale. To reach the host from elsewhere, run the route yourself (a reverse proxy, your own
`tailscale serve`, or a tailnet node of your own as claw does) and, with `remoteAccess`, the bridge advertises it: `current()` answers the HTTPS URL a paired
client may use (`directEndpoints`) and the SSH host editors open paths on (`remoteOpenTargets`, port 22, so "Open in VS
Code", file links and the file preview work); `subscribe` reports changes, and connected clients get a fresh config.
T3's server discovers these on its own machine; this host is told.

## What works

Threads, "No project" threads, moving a thread to another project or to No project, thread titles (rename, generated titles, "Regenerate title"), prompts, steering, queued follow-ups (send now, edit, cancel, promote to steer), the sidebar (settle, automatic settlement, pins and their order, the dragged order, archive, snooze, unread across devices, live order and status for threads nobody is looking at), inline HTML pages the agent publishes (`T3Attachment.htmlTools`: T3's `html_render`, and `html_preview` with `preview`), interrupts, per-thread model and thinking level, undo,
crash resume, T3's settings (star, hide and reorder models in the picker), adding, renaming, repointing and removing projects (an agent too, with T3's project tools), image attachments, thread search, the Usage page, scheduled tasks (interval, fixed time, one-time and webhook triggers), threads that start and drive other threads (`T3Attachment.threadTools`: a child shows as T3's subagent card and
nests under its parent as a full thread, and what it asks with `ask_user` is its parent's to answer, with T3's
`t3_pending_request`; the example agent has them),
and Connections (pairing links, paired devices, revoking), plus a route you run advertised to T3 (`remoteAccess`: the
URL paired clients learn as the one `directEndpoint`, and the SSH host for "Open in VS Code" and file links). T3's file panel works through the execution environment: browse, open, edit and save in any folder the agent can see (writes stay on a project root; the agent may edit the same file, last write wins), with quick-open and content search. Search walks the environment.
Git and terminals are refused on purpose: the agent works in real folders with `bash`. Workspace images, HTML and
PDFs preview through signed asset URLs served from the execution environment; audio and video files preview the same
way, and an HTML page's relative CSS, scripts, fonts and images load under its token. T3's Browser panel is available
only when the host configures `preview`; it is a real browser tab, not a file viewer. With `notifyUser`, a user who
is not looking at any T3 client is told once when a thread needs them or finishes (you deliver it). Every call and its
status: [`docs/capabilities.md`](docs/capabilities.md).

Known limitations:
- T3 shows only threads created through T3, not conversations started by other code on the same Harness.
- In T3's desktop app the agent is a second computer: its first-run wizard lists only Codex and Claude, and
  Settings → Sharing & access opens on the desktop's own machine (the agent's is picked under "Showing access for").
- T3 shows "Server update available" when the app is newer than the pinned T3 version. Dismissing it is safe.
- A page left open across a host restart can land on the browser's "site can't be reached" screen: T3's app reloads
  itself once when a lazily loaded chunk fails to fetch, and during the restart there is nothing to reload into. Reload
  the page — the thread and its messages come back exactly as they were, including one holding a message the host was
  sent just before it died.
- Attachments are images and files, kept in `attachmentsDir` in the environment and named to the model by path (a block
  of `Attachments:` and one `- <path>` line each); an image also goes inline when the model takes images. Nothing removes
  them, a deleted thread's included. Without `attachmentsDir` the host takes none.
- Usage counts each thread's current history: tokens spent on turns later undone drop out. Cost is what pi
  reports (no rate table), so cache savings show $0.00 and a free model shows "Unpriced".
- A task parked by pi's crash-loop guard (after 5 crashes without progress) keeps its thread "running"; Stop clears it.
- Stop answers within a second and shows T3's "Stopping" banner at once. The run ends when its tool calls have
  returned: at once for a tool that listens for its abort (or is wrapped `abortable`). One that does not keeps the
  banner up, "Agent not responding to Stop" after 10 seconds, until it returns. There is no Force stop: pi-durable
  cannot end a task that is still running. A run whose tasks ended outside pi-durable (task records changed in the
  database, the thread's live state left showing a run) has nothing left to abort; Stop ends it, and logs that it did.
- Settings `snoozeLimitedThreads` and `easDeviceHosts` are stored but act on nothing here.
- Search has no index: each query reads every thread.
- Scheduled tasks: worktree workspaces are refused on a Git repository (T3's form defaults to one; pick "Use the project
  checkout"); elsewhere they are stored as the project root, as T3 does.
- Behind a proxy (the route you run for `remoteAccess`) every request arrives from the proxy's address, so the pairing
  rate limiter's buckets are shared by everyone who comes through it: after ten wrong codes in a minute from anyone
  behind it, a mistyped code is answered "Too many pairing attempts" for that minute. A right code always pairs.
- A page that rebinds a hostname to the port gets no credentials, but can read the public descriptor and spend the
  pairing rate limit.

## Tests

```sh
pnpm test        # serial: each file starts real hosts; no credentials, no network, never touches ~/.pi
pnpm typecheck
pnpm smoke       # T3's web app in Chromium: pairing, prompts, undo, crash resume, projects, Connections
FACET_PORT=5070 dev/pack-proof.sh   # the packed tarball and a git install, each outside the repo, in a browser
```

`PI_DURABLE_T3_LIVE_MODEL=<provider>/<model> pnpm test` also runs one real-model turn.

`test/transfer-budget.test.ts` holds what a client is sent (bytes on the wire and decoded, messages, snapshots) and
how long it waits (a command answered, shown in the thread, shown in the sidebar) to ceilings, on the real HTTP and
WebSocket transports; `TRANSFER_BUDGET_REPORT_PATH=<file>` writes the observed numbers as Markdown, which CI puts in
the run's summary. `npx vitest run --config bench/vitest.config.ts bench/transfer.bench.test.ts` measures the same
scenario at other sizes (see the file's header), and with a slow `messageContext` hook.

The suite runs one file at a time on purpose. It starts real host processes and SQLite stores; a parallel run on a
small host can exhaust memory and swap. Keep `fileParallelism: false` in `vitest.config.ts` unless the host has
headroom, and do not add `--no-file-parallelism=false` by habit.

Releasing (bumping T3 or pi, versions, the npm release on a `v*` tag): [`.agents/skills/bump-pins`](.agents/skills/bump-pins/SKILL.md).

## Public API

`"."` is the only entry point.

- `attachT3(harness, options): Promise<T3Attachment>` (the options are documented in the comments of its options type,
  which has no exported name).
- `T3Attachment`: `closed`, `close()`, `setTitle(threadId, title)`, `threadTools(options)`, `htmlTools(options)` (needs
  `attachmentsDir`), `secretRequests(sink)` (a `SecretSink`), `askUser()`, `plainResults(registry)`, `requestPriority()`, `promptProcessing()`, `textGenerationModel()`, and (when `preview`
  is configured) `previewBrowser.open(conversationId, url)`, whose session has `id`, `page`, `touch()` and `close()`.
- `mintPairingCode(stateDir): { code }`: a single-use pairing code, no server needed.
- `abortable(tool)`: a tool whose call returns the moment Stop aborts it, for a tool that does not listen for
  `context.abortSignal` itself. pi-durable ends a run only when its tool calls have returned, so one such tool holds
  the user's Stop until its work ends.
- `t3.queuedCommands()` (an extension to install on the Harness's registry): a `/compact` or a `/reload` sent as a
  queued message while the agent works waits its turn. It is a queued message like any other until it is the next one;
  then the run that ends does what it says before the messages behind it go on: the context is compacted, or the next
  message's request renders the system prompt again. Without the extension, with no run to wait behind, or sent any
  other way, each is answered at once. It relies on pi-durable placing queued messages one at a time (`followUpMode`,
  the default). The other commands (`/context`, `/undo`, `/redo`, `/tree`, `/continue`) are answered when they arrive.
- `t3.promptProcessing()` (an extension to install on the Harness's registry): a provider request whose first output
  has not arrived after ten seconds shows a quiet `dynamic_tool` row ("Prompt processing…") in the thread's active run;
  it disappears when output arrives or the request ends. pi-durable has no prompt-processing event of its own: the
  extension's `beforeProviderRequest` hook records when a request body is about to be sent, and its `afterResponse`
  hook clears it on the terminal response. The bridge keeps the start in memory only — a restart forgets it, and the
  next request records anew — and shows only elapsed waiting, not provider progress.
- `t3.requestPriority()` (an extension to install on the Harness's registry): each thread's request priority, T3's
  "Priority" option (Inherited, Urgent, Normal, Relaxed). pi sends a request the `priority` field (vLLM's: lower is
  taken sooner) only for a model whose `compat.vllmPriority` is set in models.json, on its provider or on the model,
  and only those models show the option. A thread's choice replaces that value: Urgent -5, Normal 0, Relaxed 5. On
  Inherited, which every thread starts on, a thread runs at its parent's (a subagent's, a side chat's), else at
  models.json's value. A fork takes its source's choice when it is made and goes its own way after. A model without
  the setting keeps the thread's choice for when it is back. Without the extension a choice is kept and shown, not
  sent.
- `t3.plainResults(registry)` (an extension to install on the Harness's registry, last): what a tool result says
  besides its output is written for the model as pi coding agent writes it, a plain line after the output (`Command
  exited with code 3`, `[Showing the last 1998 lines. Full output: <file>]`, `(no output)`), where pi-durable puts it
  in a `<harness>` block. A call that was cut off says by whom (`Command interrupted by the user; it may have
  partially run`, another agent with its reason, a restart of the harness), and one that did not run says `Not run:`
  and why. For the calls the model makes. Install it after every extension whose `afterTool` changes a result, and
  pass the registry the Harness reads (a tool's output bound is read from it). The rows of
  [capabilities.md](docs/capabilities.md) say what it cannot reach.
- `t3.messageContext(hook)` (an extension to install on the Harness's registry): context for the model about each
  message that starts or steers a turn, such as memories recalled for it. The message itself is taken at once; the run
  that answers it asks the hook before its next request, so a slow recall delays the model's answer, not the sender,
  and Stop ends the wait. The request says whether the message opens the model's context (`opensContext`: nothing in
  the context before it was given context, as for a thread's first message and the first after a compaction), for a
  hook that gives context once a context, and the summary the context begins with after a compaction (`summary`), for
  one that looks context up by more than a short message. The text becomes part of the message through a context edit
  (an `app.message-context` entry), outside its text and thread search and the same in every later request, so the
  prompt cache holds. T3 shows it as a tool row right after the message (`shownAs`: a name and an input, the text as
  output), so the user sees what the model was given; no tool ran, and `thread_read`'s tool-call count leaves it out.
  Not called for notes or a child's report; the run waits at most 10 seconds, and a failure or timeout is logged while
  the message goes on without it.
- `updates` (an `attachT3` option): your host's own versions and how it moves between them (`check`, `install`,
  `restart`, the `command` a person would run, and your host's `name`). T3 then shows the `pi` provider's version
  as "claw 680f25f, pi 1.10.0, t3 0.1.16" (your name and version, then what the host is built on), says when a newer
  one is available, and offers Update, in the web app and the desktop app: on this host the provider is your
  agent, and T3's provider update is the one update button both apps have. `install` resolves before any restart;
  the bridge answers T3 and then calls `restart`. A `note` from `check` is shown where T3 says an update is available.
- `hiddenModels()` (on the attachment): the models the user hid from T3's model picker, as `provider/model` slugs,
  read at each call. For an integrator that lists models to its agent (pi-durable's codemode does, with `models.*`)
  and wants that list to be the picker's. Nothing refuses a thread that names a hidden model.
- `threadOf(conversationId)` (on the attachment): the thread a conversation is the head of and where it came from
  (`createdBy`: a person, an agent's `thread_prompt`, the host for a scheduled task; its parent; whether it is a side
  chat). For an integrator that treats its conversations differently by that, such as a longer prompt cache for the
  threads a person works in.
- `scheduledTaskOf(entry)` (an export): the scheduled task that sent a message, read from the message's entry (its
  schedule, a run started by hand, or a webhook delivery), or `undefined` for a message a person or an agent sent. For
  an integrator that treats a turn a task started differently from one somebody asked for.
- `maxRetries` (an `attachT3` option): your Harness's `settings.retry.maxRetries`. pi-durable sends a failed model
  request again after a growing wait and records each failure in the transcript; T3 shows the failures in a row as one
  row that counts ("Retrying provider (3/64)", then "Provider recovered" or the error "after 64/64 retries"), and
  what a failed request left is not shown once the request is sent again. A 429 is shown as T3's usage limit: a
  warning, and once the run has given up, T3's banner with Resume. The bridge only shows the number you pass; without
  it the row counts alone.
- `requestApproval(api, ask, context)` (on the attachment): in a `beforeTool` gate of yours (pi-durable's gates), ask the
  user to approve a call on T3's approval card in the thread of the call's conversation (`ApprovalAsk`,
  `ApprovalOption`, `ApprovalDecision`). It resolves with the decision (`ApprovalOutcome`) once the user made one, and
  until then with the `sleep` your gate returns, which parks the call: the card waits, holding no process, until the
  user answers or the run is stopped, also across a restart (the same card, the same request). The gate runs again on
  every wake and decides from what this returns then, so keep its side effects idempotent. A message the user types
  meanwhile declines it, as feedback; calls of one thread that ask with the same `key` share one card.
- `threadOrigin(threadId)` (on the attachment): `threadOf` by thread id, for walking up to a thread's parent.
- `routes` (an `attachT3` option, `HostRoute`): HTTP routes of your own under `/host/` on the host's listener, such as
  an OAuth callback. They are public, so they check their callers.
- `commands` (an `attachT3` option, `HostCommand`): slash commands of your own, listed in T3's composer after this
  host's and answered in the thread they are sent in, shown there only. They run only for a message a person typed in
  a client, never for one an agent, an outside MCP client or a scheduled task sent, so a command may do what only the
  user should. A name this host answers itself is refused.
- `promptUpdateTitle` (an `attachT3` option): your words for a change of the system prompt while a thread goes on,
  given the sections that differ (`PromptSectionChange`); T3 shows it as a quiet row in the run.
- `postedText` (an `attachT3` option): your rewrite of every text the host posts into a thread on an agent's behalf (a
  child's report to its parent, the notice of a child's question). They quote other threads and reach the agent as a
  message, past your tools: keep your secrets out of them there. What agents and people send is not rewritten.
- `hostPressure` (an `attachT3` option, `HostPressure`): the load on the environment your agents work in, graded as T3
  grades its own machine's (`none`, `elevated`, `severe` for memory, CPU, storage waits and disk space). T3 cannot see
  into your environment, so you read it; it is asked every 5 seconds while a T3 client listens, and T3 warns in the
  sidebar of what is severe. Absent: T3 shows no load warnings for this host.
- `notifyUser` (an `attachT3` option, `NotifyUser`): tell a user who is not looking. It is called once, with a
  `UserNotification` (what kind, the thread, T3's words for it: "Usage limit reached" for a run a provider's limit
  ended), when a thread needs the user, fails or finishes and
  no T3 client has shown them so: at once with nobody near, else after 90 seconds unless the user proves to be there
  (input or a thread opened in a window in front, the thread on the phone app's screen, a message of theirs in the
  thread) or the thread has something newer to tell. You deliver it, as a push to a phone, say. Nothing is stored:
  `flushNotifications()` (on the attachment) sends what still waits, for your shutdown to call first. An answer whose
  last line is the word `SILENT` ends its run with none of this, in T3's own clients too. More in
  [docs/capabilities.md](docs/capabilities.md#notifications).
- `imageCheckExtension()`: only images a provider can read reach the model. A truncated or unreadable image in a
  tool result, or in a request, becomes a text saying why; without it, one broken image in the transcript makes every
  later request fail. Install it on the Harness's registry.
- `ConfigError`, `DESKTOP_APP_ORIGIN` (to list beside your own in `corsOrigins`), and the types `Logger`, `RpcCall`,
  `RpcCallFailure`, `RpcCallStub`, `RpcLog`, `TitleThread`, `TitleThreadRequest`, `TextGenerationModel`,
  `ThreadOrigin`, `MessageContext`, `MessageContextRequest`, `MessageContextAnswer`, `HostUpdates`, `RemoteAccess`,
  `RemoteAccessState`, `NotifyUser` and `UserNotification`.

T3's `@t3tools/contracts` (not on npm) is bundled into `dist/`. `effect` and `@effect/platform-node` stay external,
exact dependencies, so the bridge and the bundled contracts share one Effect: do not override `effect`.

## License

MIT, see `LICENSE`. T3 Code is MIT (T3 Tools Inc.): the package bundles T3's contracts, replicates parts of its
server, and ships T3's built web app unmodified (`web/`); the notice is `THIRD_PARTY_LICENSES`. `pnpm setup:t3`
fetches both (it is part of `prepare`, so `pnpm install` in a checkout does it). The bundle also carries the npm
packages of the Markdown parser T3's shared code uses (`unified`, `remark-parse`, `remark-gfm` and theirs, all MIT);
the build adds each one's license to `THIRD_PARTY_LICENSES`.
