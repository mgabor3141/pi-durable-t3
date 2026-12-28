// T3 `/ws` RPC handlers (Effect RPC over WsRpcGroup), behind T3's per-method scope check. Every method this host does
// not implement is refused with a message the UI shows (`unsupported.ts`), streams included, and logged.
import { basename } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { advertisedRemoteAccess } from "./remote-access.ts";
import {
	AssetAttachmentNotFoundError,
	AuthOrchestrationOperateScope,
	SecretRequestError,
	ProjectListEntriesError,
	ProjectReadFileError,
	ProjectSearchContentsError,
	ProjectSearchEntriesError,
	ProjectWriteFileError,
	AssetPreviewTypeValidationError,
	FilesystemBrowseError,
	PersistChatAttachmentsError,
	type ExecutionEnvironmentDescriptor,
	OrchestrationDispatchCommandError,
	OrchestrationSearchThreadsError,
	OrchestrationV2DispatchCommandError,
	OrchestrationV2GetShellSnapshotError,
	OrchestrationV2GetThreadProjectionError,
	OrchestrationV2ThreadLaunchError,
	ProjectMutationError,
	type ServerConfig,
	ScheduledTaskError,
	type ScheduledTaskListResult,
	ServerSettingsError,
	UsageReadError,
	WsRpcGroup,
} from "@t3tools/contracts";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as RpcSchema from "effect/rpc/RpcSchema";
import { ProjectConflict, ProjectNotFound } from "../registry.ts";
import { ProviderInstanceExists, SettingsReadError } from "../settings.ts";
import { accessChangeEvent, accessSnapshot } from "./access.ts";
import { type AuthStore } from "./auth.ts";
import { type Bridge, CommandError, ThreadIdTakenError, ThreadLaunchRefusedError } from "./bridge.ts";
import { browseFilesystem, filesystemMetadata, BrowseCurrentProjectRequired, BrowseReadDirectoryFailed, BrowseWindowsPathUnsupported } from "./browse.ts";
import { serverCwd } from "./config.ts";
import { EntriesError, FileError, type WorkspaceFiles } from "./files.ts";
import type { Logger } from "./logging.ts";
import type { ModelCatalog } from "./models.ts";
import { snapshotItem, subscriberFilter, type ThreadStreamItem, type ThreadStreamOptions } from "./thread-stream.ts";
import { type ShellItem, type ShellResumePlan, type ShellWireOptions, ShellWireTransform } from "./shell-stream.ts";
import { WrappedReadError } from "@t3tools/contracts/wrapped";
import { projectTurnItemForDetail, RpcAuthorization, withLiveTextDeltas } from "./t3-server.ts";
import { readWrappedHistory } from "./wrapped.ts";
import { PROVIDER_DRIVER, PROVIDER_INSTANCE_ID } from "./projection.ts";
import { CurrentAuthSession } from "./session-context.ts";
import { piUsagePricing, summarizeUsage } from "./usage.ts";
import type { Attachments } from "./attachments.ts";
import type { WorkspaceAssets } from "./workspace-assets.ts";
import type { ScheduledTasks } from "./scheduled-tasks.ts";
import { ThreadWorkspaceService } from "./thread-workspace.ts";
import { AssetAccessError, AssetWorkspaceResolutionError, ThreadId, PreviewInvalidUrlError, PreviewSessionLookupError, type AuthEnvironmentScope, type ProjectSettingsOverrides } from "@t3tools/contracts";
import {
	TerminalCwdNotDirectoryError,
	TerminalCwdNotFoundError,
	TerminalCwdStatError,
	TerminalHistoryError,
	TerminalNotRunningError,
	TerminalProcessChangedError,
	TerminalProviderEnvironmentError,
	TerminalProviderInstanceNotFoundError,
	TerminalResizeError,
	TerminalSessionLookupError,
	TerminalWriteError,
	type TerminalError,
} from "@t3tools/contracts/terminal";

const isAssetAccessError = Schema.is(AssetAccessError);
import type { PreviewSessions } from "./preview.ts";
import type { TerminalSessions } from "./terminal.ts";
import type { WsHandlers, WsItem, WsPayload, WsSuccess } from "./ws-types.ts";
import { attachmentRecords, clientProvenance, dispatchCommand } from "./dispatch.ts";
import { AGENT_TOOLS_UNSUPPORTED, TEXT_GENERATORS_UNSUPPORTED, unsupportedMessage, WORKFLOWS_UNSUPPORTED } from "./unsupported.ts";
import type { SecretRequests } from "./secret-requests.ts";
import type { UserNotifications } from "./user-notifications.ts";
import { messageOf } from "../host-errors.ts";
import { redactServerSettingsForClient } from "../settings-secrets.ts";
import { savePastedSecret } from "./pasted-secrets.ts";

// biome-ignore lint/suspicious/noExplicitAny: handler payloads are decoded by the RPC schemas
type Any = any;


const fromListener = <A>(
	subscribe: (emit: (value: A) => void, end: () => void) => () => void,
): Stream.Stream<A> =>
	Stream.callback<A>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() =>
				subscribe(
					(value) => Queue.offerUnsafe(queue, value),
					() => Queue.endUnsafe(queue),
				),
			),
			(unsubscribe) => Effect.sync(unsubscribe),
		),
	);

/** Items a thread subscriber may have unread before it is sent the current projection instead (T3's
 * `MAX_PENDING_UPDATES`). */
const MAX_PENDING_STREAM_ITEMS = 512;

interface RpcDeps {
	readonly bridge: Bridge;
	readonly files: WorkspaceFiles;
	readonly catalog: ModelCatalog;
	readonly descriptor: () => ExecutionEnvironmentDescriptor;
	readonly authDescriptor: ServerConfig["auth"];
	readonly auth: AuthStore;
	/** Absent: the host takes no attachments (no `attachmentsDir`). */
	readonly attachments: Attachments | undefined;
	readonly assets: WorkspaceAssets;
	readonly scheduledTasks: ScheduledTasks;
	readonly preview: PreviewSessions | undefined;
	readonly terminal: TerminalSessions;
	readonly secretRequests: SecretRequests;
	/** Absent: the integrator sends no notifications (`notifyUser`), and what clients report of themselves is dropped. */
	readonly userNotifications: UserNotifications | undefined;
	readonly log: Logger;
}

/** The host-wide settings T3 reads: the settings store's current document — one source every settings read answers from
 * (state.md) — with its sensitive values redacted, as T3 sends them to every client. */
function serverSettings(deps: RpcDeps) {
	return redactServerSettingsForClient(deps.bridge.config.settings.current());
}

/** The live threads among `threadIds`, as their shell names them (an untitled thread is "New thread"). */
function namedThreads(bridge: Bridge, threadIds: readonly string[]): { threadId: string; title: string; projectId: string }[] {
	return threadIds.flatMap((threadId) => {
		const thread = bridge.threadRecord(threadId);
		return thread === undefined ? [] : [{ threadId, title: thread.title || "New thread", projectId: thread.projectId }];
	});
}

function serverConfig(deps: RpcDeps): ServerConfig {
	const remote = deps.bridge.config.remoteAccess === undefined ? undefined : advertisedRemoteAccess(deps.bridge.config.remoteAccess.current());
	return {
		environment: deps.descriptor(),
		auth: deps.authDescriptor,
		// A host with no projects stays connectable: `serverCwd` (./config.ts) falls back to the state dir, so a cwd is
		// always answerable and a project-less host cannot throw here and drop a paired client into a reconnect loop.
		cwd: serverCwd(deps.bridge.config),
		keybindingsConfigPath: `${deps.bridge.config.stateDir}/keybindings.json`,
		keybindings: [],
		issues: [],
		providers: deps.catalog.providers(),
		availableEditors: [],
		observability: {
			logsDirectoryPath: deps.bridge.config.stateDir,
			localTracingEnabled: false,
			otlpTracesEnabled: false,
			otlpMetricsEnabled: false,
			otlpLogsEnabled: false,
		},
		settings: serverSettings(deps),
		// T3's `directEndpoints` and `remoteOpenTargets`, from the integrator's route (`remoteAccess`): its URL, and the
		// SSH host editors open paths on. No LAN addresses; without a route, none.
		directEndpoints: remote?.directEndpoints ?? [],
		...(remote?.remoteOpenTargets === undefined ? {} : { remoteOpenTargets: remote.remoteOpenTargets }),
		shellResumeCompletionMarker: true,
		shellThreadFamilies: true,
		threadResumeCompletionMarker: true,
		// `orchestration.getThreadLinkMetadata` is answered (a thread link's title and project in one call).
		threadLinkMetadata: true,
		// T3's client offers "New thread without a project" on an environment only when its config carries this folder
		// (`availableScratchWorkspaceRoot`), and the same config answers `projects.ensureScratch` for it (rpc.ts). A host
		// with no scratch dir advertises nothing, and the client offers no such thread.
		...(deps.bridge.scratchRoot === undefined ? {} : { scratchWorkspaceRoot: deps.bridge.scratchRoot }),
		// T3 0.1.17: a key pasted into the composer can be stored by `secrets.storePasted` and mentioned by its file path.
		...(deps.bridge.config.pastedSecretFilesDir === undefined ? {} : { pastedSecretFiles: true }),
		// T3 0.1.12: the host's clock, which the client's timers (snoozes, "5m ago") follow when the two disagree.
		serverTime: new Date().toISOString(),
	};
}

/** A config read. */
async function readServerConfig(deps: RpcDeps): Promise<ServerConfig> {
	return serverConfig(deps);
}

/** A config read as the contract declares its failure: the settings error T3 raises when it cannot read its config. */
const readConfigEffect = (deps: RpcDeps) =>
	Effect.tryPromise({
		try: () => readServerConfig(deps),
		catch: (cause) => new ServerSettingsError({ settingsPath: deps.bridge.config.settings.path, operation: "read-file", cause }),
	});

const toPromiseEffect = <A, E>(run: () => Promise<A>, onError: (message: string, error: unknown) => E): Effect.Effect<A, E> =>
	Effect.tryPromise({ try: run, catch: (error) => onError((error as Error).message || String(error), error) });

/** A scheduled-task call: its refusals are already the contract's `ScheduledTaskError`; anything else becomes one. */
const scheduled = <A>(run: () => Promise<A>) =>
	Effect.tryPromise({
		try: run,
		catch: (error) => (error instanceof ScheduledTaskError ? error : new ScheduledTaskError({ message: (error as Error).message || String(error) })),
	});

/** A file-call refusal as the contract's typed error: T3's `projectEntriesFailureContext` / `projectFileFailureContext`. */
const entriesFailure = (error: unknown) =>
	error instanceof EntriesError
		? { failure: error.failure, ...error.context, message: error.message, cause: error }
		: { failure: "search_index_search_failed" as const, message: (error as Error).message || String(error), cause: error };
const fileFailure = (error: unknown) =>
	error instanceof FileError
		? { failure: error.failure, ...error.context, message: error.message, cause: error }
		: { failure: "operation_failed" as const, message: (error as Error).message || String(error), cause: error };

/** The attachments, for a call that needs them; a host without an `attachmentsDir` takes none. */
function takesAttachments(deps: RpcDeps): Attachments {
	if (deps.attachments === undefined) throw new Error("This host takes no attachments: attachT3 was given no attachmentsDir.");
	return deps.attachments;
}

export function makeRpcLayer(deps: RpcDeps) {
	const { bridge, log } = deps;
	const stubbed = new Set<string>();
	const threadWorkspace = new ThreadWorkspaceService(bridge, deps.scheduledTasks);
	const previewCall = <A>(run: () => Promise<A>) =>
		Effect.tryPromise({ try: run, catch: (error) => error as Error }).pipe(
			Effect.catch((error) =>
				error instanceof PreviewInvalidUrlError || error instanceof PreviewSessionLookupError
					? Effect.fail(error)
					: Effect.die(error),
			),
		);
	const terminalFailure = (error: unknown): Effect.Effect<never, TerminalError> =>
		error instanceof TerminalCwdNotFoundError ||
		error instanceof TerminalCwdNotDirectoryError ||
		error instanceof TerminalCwdStatError ||
		error instanceof TerminalHistoryError ||
		error instanceof TerminalSessionLookupError ||
		error instanceof TerminalProviderInstanceNotFoundError ||
		error instanceof TerminalProviderEnvironmentError ||
		error instanceof TerminalNotRunningError ||
		error instanceof TerminalProcessChangedError ||
		error instanceof TerminalWriteError ||
		error instanceof TerminalResizeError
			? Effect.fail(error)
			: Effect.die(error);
	const terminalCall = <A>(run: () => Promise<A>): Effect.Effect<A, TerminalError> =>
		Effect.tryPromise({ try: run, catch: (error) => error as Error }).pipe(Effect.catch(terminalFailure));
	const terminalStream = <A>(open: (emit: (event: A) => void, end: () => void) => Promise<() => void>) =>
		Stream.callback<A, TerminalError>((queue) =>
			Effect.acquireRelease(
				Effect.tryPromise({
					try: () => open((event) => Queue.offerUnsafe(queue, event), () => Queue.endUnsafe(queue)),
					catch: (error) => error as Error,
				}).pipe(Effect.catch(terminalFailure)),
				(stop) => Effect.sync(stop),
			),
		);
	const rpcLog = bridge.config.rpcLog;
	const now = () => Date.now();
	const elapsed = (started: number) => Math.max(0, now() - started);
	const callSink = (sink: ((call: Any) => void) | undefined, call: Any) => {
		if (sink === undefined) return;
		try {
			sink(call);
		} catch (error) {
			// A debug callback must never turn into a broken RPC: report the sink's own failure and continue.
			log.warn("RPC log callback failed", { method: call.method, error: messageOf(error) });
		}
	};
	const failureMessage = (cause: Any) => {
		const error = Cause.isCause(cause) ? Cause.squash(cause) : cause;
		return messageOf(error);
	};
	/** Wrap one implemented handler: success/failure callbacks carry the method, kind and duration. Streams report when
	 * they open (their later failures are the stream's own). */
	const observe = (tag: string, handler: (payload: Any) => Any, stream: boolean): ((payload: Any) => Any) =>
		(payload) => {
			const started = now();
			if (stream) {
				try {
					const value = handler(payload);
					callSink(rpcLog?.onSuccess, { method: tag, kind: "stream", durationMs: elapsed(started) });
					return value;
				} catch (error) {
					callSink(rpcLog?.onFailure, { method: tag, kind: "stream", durationMs: elapsed(started), error: messageOf(error) });
					throw error;
				}
			}
			let effect: Any;
			try {
				effect = handler(payload);
			} catch (error) {
				callSink(rpcLog?.onFailure, { method: tag, kind: "request", durationMs: elapsed(started), error: messageOf(error) });
				throw error;
			}
			return Effect.matchCauseEffect(effect, {
				onFailure: (cause) => {
					callSink(rpcLog?.onFailure, { method: tag, kind: "request", durationMs: elapsed(started), error: failureMessage(cause) });
					return Effect.failCause(cause);
				},
				onSuccess: (value) => {
					callSink(rpcLog?.onSuccess, { method: tag, kind: "request", durationMs: elapsed(started) });
					return Effect.succeed(value);
				},
			});
		};
	const noteStub = (tag: string) => {
		if (stubbed.has(tag)) return;
		stubbed.add(tag);
		log.info("stubbed RPC called", { method: tag });
	};

	const clientOf = (sessionId: string) => {
		const session = deps.auth.sessionById(sessionId);
		return { sessionId, ...(session?.label === undefined ? {} : { label: session.label }) };
	};
	const dispatch = (command: WsPayload<"orchestration.dispatchCommand">) =>
		Effect.flatMap(CurrentAuthSession, ({ sessionId }) =>
			toPromiseEffect(
				() => dispatchCommand(bridge, command, clientProvenance(command), log, clientOf(sessionId)),
				(message) => new OrchestrationV2DispatchCommandError({ commandId: command.commandId, commandType: command.type, message }),
			).pipe(
				// What a client does says where its user is: whether a notification is still needed turns on it.
				Effect.tap(() => (deps.userNotifications === undefined ? Effect.void : Effect.map(CurrentAuthSession, ({ connectionId }) => deps.userNotifications?.command(connectionId, command)))),
				Effect.map((sequence) => ({ sequence })),
				Effect.tapError((error) => Effect.sync(() => log.warn("command failed", { type: command.type, error: error.message }))),
			),
		);

	const handlers: WsHandlers = {
		// T3 0.1.12's probe answers the host's clock, as the config does.
		"server.probe": () => Effect.sync(() => ({ serverTime: new Date().toISOString() })),
		"server.getConfig": () => readConfigEffect(deps),
		// Settings → Providers' Refresh asks `refreshModels` (T3 then drops its model caches): download the lists anew.
		// A model picker that opens asks `modelCatalogOnly` (T3 0.1.9): the lists are downloaded if the last download
		// is a few minutes old, and, as in T3, the answer is empty and the config stream carries what changed.
		// Other callers (the composer's workspace snapshot) read what the source has.
		"server.refreshProviders": (input) =>
			input.modelCatalogOnly === true
				? Effect.promise(() => deps.catalog.updateForPicker()).pipe(Effect.as({ providers: [] }))
				: Effect.promise(() =>
						// Settings' Refresh also looks for a newer version of the host, as T3's refresh checks a provider's.
						Promise.all([input.refreshModels === true ? deps.catalog.update(true) : deps.catalog.refresh(), input.refreshModels === true ? deps.catalog.hostUpdates?.check() : undefined]),
					).pipe(Effect.map(() => ({ providers: deps.catalog.providers() }))),
		// T3's Update on a provider. Here the provider is the integrator's agent, so this updates the host
		// (`host-updates.ts`): the answer carries how it went in the provider's update state, as T3's does, and a host
		// that installed a newer version restarts a moment later. Without the integrator's `updates` it is refused.
		"server.updateProvider": (input) => {
			const updates = deps.catalog.hostUpdates;
			if (updates === undefined || input.provider !== PROVIDER_DRIVER) return Effect.die(new CommandError(unsupportedMessage("server.updateProvider")));
			return Effect.promise(() => updates.update()).pipe(Effect.map(() => ({ providers: deps.catalog.providers() })));
		},
		// Onboarding step 3 scans each environment for importable agent sessions. This host has none to import — the
		// agent's conversations live in pi-durable, not in a Codex/Claude home directory — so it is answered truthfully
		// with an empty scan. The rest of `agentSessions.*` (import) stays refused (capabilities.md).
		// T3 0.1.12's mode picker asks which of a provider's modes the settings keep from running in a folder. pi offers
		// full access alone (`supportedRuntimeModes`), and no setting here limits it: none.
		"server.getProviderRuntimeModeLimits": () => Effect.succeed({ limits: [] }),
		"agentSessions.scan": () => Effect.sync(() => ({ candidates: [], scannedAt: new Date().toISOString() })),
		// T3's settings write, replicated (design.md): a PATCH merged into the current settings, optionally with one
		// provider-instance mutation applied to the same snapshot.
		"server.updateSettings": (input) =>
			Effect.try({
				try: () => {
					const settings = deps.bridge.config.settings;
					const patch = input?.patch ?? {};
					const stored = settings.stored();
					// What is written back is what the file holds, or what a client was sent of it: its sensitive values redacted.
					const shown = redactServerSettingsForClient(stored);
					// Saved, a text generator would be offered as the text generation model and never run (unsupported.ts): adding
					// or changing one is refused. Removing one, switching it off and writing back what the file holds pass: only a hand
					// edit puts one there.
					if (
						Object.entries(patch.textGenerators ?? {}).some(([id, generator]) => {
							const kept = stored.textGenerators[id as keyof typeof stored.textGenerators];
							const sent = shown.textGenerators[id as keyof typeof shown.textGenerators]!;
							return generator !== null && (kept === undefined || ![kept, sent].some((entry) => isDeepStrictEqual(generator, entry) || isDeepStrictEqual(generator, { ...entry, enabled: false })));
						})
					)
						throw new Error(TEXT_GENERATORS_UNSUPPORTED);
					// T3 0.1.12's Labs → Workflows: turned on, the web app offers a workflows page whose every call is refused here.
					if (patch.workflowsEnabled === true) throw new Error(WORKFLOWS_UNSUPPORTED);
					// T3 0.1.14's MCP gateway, and the MCP servers and skill switches its Settings → Tools saves (unsupported.ts):
					// adding a server or a skill switch, or changing one (but for turning a server off) is refused. Removing one,
					// emptying a list, and writing back what the file holds pass: only a hand edit puts them there, and the web
					// app writes a project's whole entry, spread from the stored one. Since 0.1.18 the gateway switch is only in
					// the managed policy file (not in the settings patch).
					const addsServer = (servers: Readonly<Record<string, object | null>> | undefined, kept: Readonly<Record<string, object>> | undefined, sent: Readonly<Record<string, object>> | undefined) =>
						Object.entries(servers ?? {}).some(([name, server]) => server !== null && (kept?.[name] === undefined || ![kept[name], sent?.[name]].some((entry) => isDeepStrictEqual(server, entry) || isDeepStrictEqual(server, { ...entry, enabled: false }))));
					const addsSkill = (skills: Readonly<Record<string, boolean>> | undefined, kept: Readonly<Record<string, boolean>> | undefined) => Object.entries(skills ?? {}).some(([name, off]) => kept?.[name] !== off);
					const keptProjects = stored.projectSettingsOverrides as Readonly<Record<string, ProjectSettingsOverrides>> | undefined;
					const sentProjects = shown.projectSettingsOverrides as Readonly<Record<string, ProjectSettingsOverrides>> | undefined;
					if (
						addsServer(patch.mcpServers, stored.mcpServers, shown.mcpServers) ||
						(patch.disabledSkills ?? []).some((name) => !stored.disabledSkills.includes(name)) ||
						Object.entries(patch.projectSettingsOverrides ?? {}).some(([projectId, entry]) => addsServer(entry?.mcpServers, keptProjects?.[projectId]?.mcpServers, sentProjects?.[projectId]?.mcpServers) || addsSkill(entry?.disabledSkills, keptProjects?.[projectId]?.disabledSkills))
					)
						throw new Error(AGENT_TOOLS_UNSUPPORTED);
					return redactServerSettingsForClient(input?.providerInstanceMutation === undefined ? settings.update(patch) : settings.updateProviderInstance(input.providerInstanceMutation, patch));
				},
				// Build the contract's own class: `settingsPath` and `operation` are required, so a hand-rolled literal fails
				// the schema encode at the boundary and reaches the client as a defect, not a refusal (capabilities.md).
				catch: (error) =>
					error instanceof ProviderInstanceExists
						? new ServerSettingsError({
								settingsPath: deps.bridge.config.settings.path,
								operation: "create-provider-instance",
								providerInstanceId: error.instanceId,
								cause: error,
							})
						: error instanceof SettingsReadError
							? new ServerSettingsError({ settingsPath: deps.bridge.config.settings.path, operation: "read-file", cause: error.cause })
							: new ServerSettingsError({
								settingsPath: deps.bridge.config.settings.path,
								operation: "write-file",
								providerInstanceId: PROVIDER_INSTANCE_ID,
								cause: error,
							}),
				}).pipe(
					Effect.tapError((error: ServerSettingsError) => Effect.sync(() => log.warn("settings update refused", { operation: error.operation, cause: error.cause instanceof Error ? error.cause.message : String(error.cause) }))),
				),
		// Projects through `projects.mutate` (the sendable surface); every refusal is the contract's `ProjectMutationError`.
		"projects.mutate": (mutation) =>
			Effect.tryPromise({
				try: () => bridge.mutateProject(mutation),
				catch: (error) =>
					new ProjectMutationError({
						commandId: mutation.commandId,
						message: error instanceof ProjectConflict || error instanceof ProjectNotFound ? error.message : (error as Error).message || String(error),
					}),
			}),
		// Finds or creates the "No project" project (`../scratch.ts`), answered as T3's server answers it: the folder is
		// re-made, the project found-or-created, and the reply is its id. The declared failure is the dispatch error T3
		// maps every Scratch failure to.
		"projects.ensureScratch": () =>
			toPromiseEffect(
				() => bridge.ensureScratch(),
				(message) => new OrchestrationDispatchCommandError({ message }),
			),
		// "Move to project" and "Continue without project" (`thread-workspace.ts`); every refusal is the dispatch error T3
		// answers it with, which the dialog shows.
		"threads.moveWorkspace": (input) =>
			toPromiseEffect(
				() => threadWorkspace.moveWorkspace(input),
				(message) => new OrchestrationDispatchCommandError({ message }),
			),
		// T3's file chips: a reply's mentioned paths, as metadata read through the environment (`browse.ts`).
		"filesystem.getMetadata": (input) =>
			Effect.promise(async () => {
				const entries = await filesystemMetadata(deps.bridge.config.env, input.paths, deps.bridge.config.context ?? BACKGROUND_CONTEXT);
				return { entries };
			}),
		// The read-only directory listing that feeds the "Add project" picker; T3's own semantics, this host's trust model.
		"filesystem.browse": (input) =>
			Effect.tryPromise({
				try: () => browseFilesystem({ partialPath: input.partialPath, ...(input.cwd === undefined ? {} : { cwd: input.cwd }), env: deps.bridge.config.env, context: deps.bridge.config.context ?? BACKGROUND_CONTEXT }),
				catch: (error) =>
					new FilesystemBrowseError({
						partialPath: input.partialPath,
						...(input.cwd === undefined ? {} : { cwd: input.cwd }),
						failure:
							error instanceof BrowseWindowsPathUnsupported
								? "windows_path_unsupported"
								: error instanceof BrowseCurrentProjectRequired
									? "current_project_required"
									: "read_directory_failed",
						...(error instanceof BrowseReadDirectoryFailed ? { parentPath: error.parentPath, ...(error.pathMissing ? { pathMissing: true } : {}) } : {}),
					}),
			}),
		// T3's file panel and quick-open (`files.ts`, replicated from `apps/server/src/workspace`). The `cwd` must be a root this
		// host knows; every failure is the contract's own typed error.
		"projects.listEntries": (input) =>
			Effect.tryPromise({ try: () => deps.files.list(input), catch: (error) => new ProjectListEntriesError({ cwd: input.cwd, ...entriesFailure(error) }) }),
		"projects.searchEntries": (input) =>
			Effect.tryPromise({ try: () => deps.files.searchEntries(input), catch: (error) => new ProjectSearchEntriesError({ cwd: input.cwd, queryLength: input.query.length, limit: input.limit, ...entriesFailure(error) }) }),
		"projects.searchContents": (input) =>
			Effect.tryPromise({ try: () => deps.files.searchContents(input), catch: (error) => new ProjectSearchContentsError({ cwd: input.cwd, queryLength: input.query.length, limit: input.limit, ...entriesFailure(error) }) }),
		"projects.readFile": (input) =>
			Effect.tryPromise({ try: () => deps.files.readFile(input), catch: (error) => new ProjectReadFileError({ cwd: input.cwd, relativePath: input.relativePath, ...fileFailure(error) }) }),
		"projects.writeFile": (input) =>
			Effect.tryPromise({ try: () => deps.files.writeFile(input), catch: (error) => new ProjectWriteFileError({ cwd: input.cwd, relativePath: input.relativePath, ...fileFailure(error) }) }),
		// What a client says of itself (in front, focused, touched lately). T3 paces its background polling by it; here
		// it decides whether the user needs telling (`user-notifications.ts`), and without `notifyUser` it is dropped.
		"server.reportClientActivity": (input) =>
			deps.userNotifications === undefined ? Effect.void : Effect.map(CurrentAuthSession, ({ connectionId }) => deps.userNotifications?.report(connectionId, input)),
		// T3's secret card: the user's answer to a `request_secret` call, saved into the asking tool's store (`secret-requests.ts`).
		"secrets.answerRequest": (input) =>
			Effect.tryPromise({
				try: () => deps.secretRequests.answer(input),
				catch: (error) => (error instanceof SecretRequestError ? error : new SecretRequestError({ reason: "store_failed", cause: error })),
			}),
		// T3 0.1.17's composer-pasted secrets: an owner-only file under `pastedSecretFilesDir`, returned as its path.
		"secrets.storePasted": (input) =>
			Effect.tryPromise({
				try: async () => {
					const dir = deps.bridge.config.pastedSecretFilesDir;
					if (dir === undefined) throw new Error("pasted secret files are not configured");
					if ("reference" in input) throw new Error("secret provider references are not supported by pi-durable-t3");
					const file = await savePastedSecret(deps.bridge.config.env, dir, input.value, deps.bridge.config.context ?? BACKGROUND_CONTEXT);
					return { file };
				},
				catch: (error) => (error instanceof SecretRequestError ? error : new SecretRequestError({ reason: "store_failed", cause: error })),
			}),
		// T3 0.1.18's Wrapped year: `server.getWrappedHistory` is answered from our threads (wrapped.ts).
		"server.getWrappedHistory": () =>
			toPromiseEffect(
				() => readWrappedHistory(bridge, deps.catalog),
				(_message, error) => new WrappedReadError({ cause: error }),
			),
		// T3's usage view. `server.getUsageSummary` is answered from what pi-durable records per turn (tokens, cost,
		// model) — replicated bucketing from T3, provider-reported cost, fields pi has no value for omitted (see
		// `usage.ts`). An invalid window is T3's typed `UsageReadError` (the client shows it); a scan that throws while
		// reading conversations is `scanFailed`. `server.refreshUsageRates` is on the client's refresh path: it answers
		// this host's pricing truthfully (no rate table — pi prices its own turns), never a fetched LiteLLM table.
		"server.getUsageSummary": (input) =>
			Effect.tryPromise({
				try: () => bridge.usageConversations().then((conversations) => summarizeUsage(input, conversations, bridge.config.stateDir)),
				catch: (error) =>
					error instanceof UsageReadError
						? error
						: new UsageReadError({ reason: "scanFailed", detail: (error as Error).message || "The usage scan failed.", cause: error }),
			}),
		"server.refreshUsageRates": () => Effect.sync(() => piUsagePricing()),
		// Attachments (capabilities.md): uploads wait in the state dir until their message is sent, which keeps them in the
		// environment (`attachments.ts`). Without an `attachmentsDir` the host advertises no uploads, so a client never
		// calls these; one that does anyway fails.
		"attachments.createUploadUrl": (input) =>
			Effect.sync(() => takesAttachments(deps).mintUpload(input)),
		"attachments.delete": (input) =>
			Effect.sync(() => deps.attachments?.deleteUpload(input.attachmentId)),
		// T3's data-URL path: the client sends an image inline, and it is kept in the environment at once.
		"assets.persistChatAttachments": (input) =>
			Effect.tryPromise({
				try: async () => ({ attachments: await takesAttachments(deps).persist(input.threadId, input.messageId, input.attachments ?? []) }),
				catch: (error) => new PersistChatAttachmentsError({ message: (error as Error).message || String(error) }),
			}),
		"assets.createUrl": (input) => {
			const resource = input.resource;
						if (resource?._tag === "workspace-file" || resource?._tag === "media-file" || resource?._tag === "draft-workspace-file" || resource?._tag === "tool-output-image") {
				return Effect.tryPromise({
					try: () => deps.assets.issue(resource),
					// \`issue\` throws the contract's own asset errors; anything else (the environment failing) is a resolution failure.
					catch: (error) => (isAssetAccessError(error) ? error : new AssetWorkspaceResolutionError({ resource, cause: error })),
				});
			}
			// Favicon/native-app-icon/github resources are not served by this host: the file panel reads text through `projects.readFile`.
			if (resource?._tag !== "attachment") return Effect.fail(new AssetPreviewTypeValidationError({ resource }));
			const attachments = deps.attachments;
			if (attachments === undefined) return Effect.fail(new AssetAttachmentNotFoundError({ resource }));
			return Effect.promise(() =>
				attachments
					.mintAssetUrl({
						attachmentId: resource.attachmentId,
						...(typeof resource.fileName === "string" ? { fileName: resource.fileName } : {}),
						...(typeof resource.mimeType === "string" ? { mimeType: resource.mimeType } : {}),
					})
					.catch(() => null),
			).pipe(Effect.flatMap((minted) => (minted === null ? Effect.fail(new AssetAttachmentNotFoundError({ resource })) : Effect.succeed(minted))));
		},
		// T3 0.1.14's `ThreadViewers.watchPreviewTheme`: the client's theme counts while it keeps the stream open.
		subscribeHtmlPreviewTheme: ({ threadId, theme }) =>
			fromListener<true>((emit) => {
				const stop = bridge.previewThemes.watch(threadId, theme);
				emit(true);
				return stop;
			}),
		// The config stream: the store's change signal is what emits `settingsUpdated`, the event on which the projection
		// replaces `config.settings` (capabilities.md). As T3 does, the changes are listened to before the config is read
		// ("Buffer changes through discovery and the initial snapshot's send."), and those made meanwhile follow the snapshot.
		subscribeServerConfig: (input) =>
			Stream.callback<WsItem<"subscribeServerConfig">, ServerSettingsError>((queue) => {
				const held: WsItem<"subscribeServerConfig">[] = [];
				let emit = (item: WsItem<"subscribeServerConfig">): void => void held.push(item);
				const listen = Effect.sync(() => {
					const stopCatalog = deps.catalog.onChange(() =>
						emit({ version: 1, type: "providerStatuses", payload: { providers: deps.catalog.providers() } }),
					);
					const stopSettings = bridge.config.settings.subscribe(() =>
						emit({ version: 1, type: "settingsUpdated", payload: { settings: serverSettings(deps) } }),
					);
					// A change of route (the tailnet came up, a name changed) is a fresh snapshot, as T3 sends one when its
					// late discovery of endpoints or SSH targets lands.
					const stopRemote = bridge.config.remoteAccess?.subscribe(() =>
						void readServerConfig(deps).then(
							(config) => emit({ version: 1, type: "snapshot", config }),
							() => undefined,
						),
					);
					// T3 0.1.14 gates the load on the client asking for it ("older clients reject them and lose their config
					// subscription"); the latest follows the snapshot, then each change.
					const stopPressure = input.hostPressure === true ? bridge.hostPressure?.watch((payload) => emit({ version: 1, type: "hostPressureUpdated", payload })) : undefined;
					return () => {
						stopCatalog();
						stopSettings();
						stopRemote?.();
						stopPressure?.();
					};
				});
				return Effect.acquireRelease(listen, (stop) => Effect.sync(stop)).pipe(
					Effect.andThen(readConfigEffect(deps)),
					Effect.map((config) => {
						Queue.offerUnsafe(queue, { version: 1, type: "snapshot", config });
						for (const item of held) Queue.offerUnsafe(queue, item);
						emit = (item) => Queue.offerUnsafe(queue, item);
					}),
				);
			}),
		// The server lifecycle stream (T3's `subscribeServerLifecycle`): the opening snapshot — `welcome` (the
		// environment + cwd, what the web app's onboarding gate reads to confirm this workspace) then `ready` —
		// followed by live events. This host self-updates never, so after the snapshot the stream stays open and
		// silent. A refused (dying) stream breaks the web app's connection reducer, so the snapshot is required.
		subscribeServerLifecycle: () => {
			const environment = deps.descriptor();
			const cwd = serverCwd(deps.bridge.config);
			return Stream.concat(Stream.make<WsItem<"subscribeServerLifecycle">[]>({ version: 1, sequence: 0, type: "welcome", payload: { environment, cwd, projectName: basename(cwd) || cwd } }, { version: 1, sequence: 1, type: "ready", payload: { at: new Date().toISOString(), environment } }), Stream.never);
		},
		// The Connections access stream (T3's `subscribeAuthAccess`): the snapshot first (links + sessions, `current` for
		// this socket's session), then the store's changes as incremental events at an increasing revision (the client
		// reducer folds each into the snapshot; it never re-reads the store). `current` is the viewer's own client. The
		// changes are listened to from the moment the snapshot is read (T3 0.1.11), so none made while the snapshot is
		// on its way is lost.
		subscribeAuthAccess: () =>
			Stream.unwrap(
				Effect.map(CurrentAuthSession, ({ sessionId }) =>
					fromListener<WsItem<"subscribeAuthAccess">>((emit) => {
						let revision = 1;
						const stop = deps.auth.onAccessChange((change) => emit({ ...accessChangeEvent(deps.auth, change, sessionId), revision: ++revision }));
						emit({ version: 1, revision: 1, type: "snapshot", payload: accessSnapshot(deps.auth, sessionId) });
						return stop;
					}),
				),
			),
		// T3's thread links and relationship rows (`ProjectionStore.getThreadTitles`, `getThreadLinkMetadata`): the
		// requested threads that exist, archived ones and side chats included; a deleted or unknown id is absent.
		[`orchestration.getThreadTitles`]: (input) =>
			Effect.sync(() => Object.fromEntries(namedThreads(bridge, input.threadIds).map((thread) => [thread.threadId, thread.title])) as WsSuccess<"orchestration.getThreadTitles">),
		[`orchestration.getThreadLinkMetadata`]: (input) =>
			Effect.sync(
				() => Object.fromEntries(namedThreads(bridge, input.threadIds).map((thread) => [thread.threadId, { title: thread.title, projectId: thread.projectId }])) as WsSuccess<"orchestration.getThreadLinkMetadata">,
			),
		[`orchestration.getArchivedShellSnapshot`]: () => Effect.sync(() => bridge.archivedShellSnapshot() as unknown as WsSuccess<"orchestration.getArchivedShellSnapshot">),
		// T3's `orchestration.getThreadFamily`: active threads sharing the requested thread's lineage root, the rows
		// `omitIdleSubagents` leaves out of the shell.
		[`orchestration.getThreadFamily`]: (input) =>
			toPromiseEffect(
				async () => {
					const family = await bridge.threadFamily(input.threadId);
					return {
						...family,
						...(input.compactShell === true ? { compactShell: true as const } : {}),
						...(input.compactIds === true ? { idTable: true as const } : {}),
					} as WsSuccess<"orchestration.getThreadFamily">;
				},
				(message, cause) => new OrchestrationV2GetShellSnapshotError({ message: `Failed to load thread family: ${message}`, cause }),
			),
		// The changes are listened to from the moment the snapshot is read, as T3 follows the snapshot from its sequence
		// (`completionThenLive(loaded.snapshot.snapshotSequence)`), so none made while the snapshot is on its way is lost.
		// T3's shell stream: a snapshot (trimmed/compact when asked) or a cursor resume (replayed changes, or head),
		// then `synchronized` with the replay high-water, then live rows shaped by `acceptShellDeltas`.
		// A cursor that cannot be replayed answers with `snapshot-required` when the client accepts HTTP fallback.
		[`orchestration.subscribeShell`]: (input) =>
			Stream.callback<WsItem<"orchestration.subscribeShell">>((queue) =>
				Effect.acquireRelease(
					Effect.sync(() => {
						const options: ShellWireOptions = {
							omitIdleSubagents: input.omitIdleSubagents === true,
							omitOlderSettled: input.omitOlderSettled === true,
							compactShell: input.compactShell === true,
							compactIds: input.compactIds === true,
							acceptShellDeltas: input.acceptShellDeltas === true,
						};
						const transform = new ShellWireTransform(options);
						let ended = false;
						const emit = (item: WsItem<"orchestration.subscribeShell">) => {
							if (ended) return;
							Queue.offerUnsafe(queue, item);
						};
						// Listen from the moment the snapshot/replay is read, so nothing made meanwhile falls between them.
						const stop = bridge.onShell((item) => {
							const transformed = transform.item(item as ShellItem);
							if (transformed !== undefined) emit(transformed as WsItem<"orchestration.subscribeShell">);
						});
						const plan: ShellResumePlan =
							input.afterSequence === undefined
								? { kind: "snapshot" }
								: bridge.shellResume(input.afterSequence, input.eventLogId);
						if (plan.kind === "snapshot" && input.httpSnapshotFallback === true) {
							ended = true;
							Queue.offerUnsafe(queue, { kind: "snapshot-required" } as WsItem<"orchestration.subscribeShell">);
							Queue.endUnsafe(queue);
							return () => stop();
						}
						if (plan.kind === "snapshot") {
							const snapshot = bridge.shellSnapshot({ omitIdleSubagents: input.omitIdleSubagents === true });
							emit(transform.snapshot(snapshot) as WsItem<"orchestration.subscribeShell">);
							if (input.requestCompletionMarker === true) {
								emit({ kind: "synchronized", throughSequence: snapshot.snapshotSequence, eventLogId: bridge.shellEventLogId } as WsItem<"orchestration.subscribeShell">);
							}
						} else if (plan.kind === "head") {
							if (input.requestCompletionMarker === true) {
								emit({ kind: "synchronized", throughSequence: plan.throughSequence, eventLogId: bridge.shellEventLogId } as WsItem<"orchestration.subscribeShell">);
							}
						} else {
							for (const item of plan.items) {
								const transformed = transform.item(item);
								if (transformed !== undefined) emit(transformed as WsItem<"orchestration.subscribeShell">);
							}
							if (input.requestCompletionMarker === true) {
								emit({ kind: "synchronized", throughSequence: plan.throughSequence, eventLogId: bridge.shellEventLogId } as WsItem<"orchestration.subscribeShell">);
							}
						}
						return () => {
							ended = true;
							stop();
						};
					}),
					(stop) => Effect.sync(stop),
				),
			),
		// T3's thread stream (`subscribeOrchestrationV2Thread`): the events after `afterSequence` when the host can replay
		// them, else a snapshot — bounded when the client accepts one — then live events; one completion marker after the
		// first update. A thread the host does not know fails the stream with the contract's typed not-found — never a
		// fabricated snapshot that leaves the panel open (design.md, Invariants).
		[`orchestration.subscribeThread`]: (input) =>
			Stream.unwrap(
				Effect.sync(() => {
					if (!bridge.hasThread(input.threadId)) {
						return Stream.fail(new OrchestrationV2GetThreadProjectionError({ threadId: input.threadId, message: `Unknown thread: ${input.threadId}` }));
					}
					const options: ThreadStreamOptions = {
						bounded: input.acceptBoundedSnapshot === true,
						deferWork: input.acceptDeferredWork === true,
						compactTurnItems: input.acceptCompactTurnItems === true,
						dedupeBodies: input.acceptDedupedBodies === true,
						compactIds: input.acceptCompactIds === true,
						compactItemBodies: input.acceptCompactItemBodies === true,
					};
					const filter = subscriberFilter(options);
					let first = true;
					const raw = Stream.callback<ThreadStreamItem>((queue) =>
						Effect.acquireRelease(
							Effect.sync(() =>
								// The stream ends when the thread is deleted.
								bridge.subscribeThread(
									input.threadId,
									input.afterSequence,
									(update) => {
										if (update.kind === "snapshot") {
											// A snapshot supersedes whatever the client has not read yet.
											Queue.flushUnsafe(queue);
											Queue.offerUnsafe(queue, snapshotItem(update.sequence, update.projection, options));
										} else {
											// A client this far behind gets the current projection instead of the backlog (T3's live budget).
											if (Queue.sizeUnsafe(queue) + update.items.length > MAX_PENDING_STREAM_ITEMS) {
												const current = bridge.currentStream(input.threadId);
												Queue.flushUnsafe(queue);
												if (current !== undefined) Queue.offerUnsafe(queue, snapshotItem(current.sequence, current.projection, options));
											} else {
												for (const item of update.items) Queue.offerUnsafe(queue, item);
											}
										}
										if (first) {
											first = false;
											if (input.requestCompletionMarker === true) Queue.offerUnsafe(queue, { kind: "synchronized" } as ThreadStreamItem);
										}
									},
									() => Queue.endUnsafe(queue),
								),
							),
							(unsubscribe) => Effect.sync(unsubscribe),
						),
					);
					const encoded = input.acceptTextDeltas === true ? withLiveTextDeltas(raw as never) : raw;
					return Stream.map(encoded, (item) => filter(item as ThreadStreamItem)) as Stream.Stream<ThreadStreamItem>;
				}),
			),
		// T3's `orchestration.getTurnItem`: the full item behind a row whose output the wire withheld (`outputOmitted`),
		// bounded to 256 KiB as T3 bounds an on-demand read. `{ item: null }` for an item the thread does not have.
		[`orchestration.getTurnItem`]: (input) =>
			toPromiseEffect(
				async () => {
					const item = await bridge.turnItem(input.threadId, input.itemId);
					return { item: item === null ? null : projectTurnItemForDetail(item) };
				},
				(message) => new OrchestrationV2GetThreadProjectionError({ threadId: input.threadId, message: `Failed to load turn item: ${message}` }),
			),
		[`orchestration.getThreadProjection`]: (input) =>

			toPromiseEffect(
				() => bridge.projection(input.threadId),
				(message) => new OrchestrationV2GetThreadProjectionError({ threadId: input.threadId, message }),
			).pipe(Effect.map((result) => result.projection)),
		[`orchestration.launchThread`]: (input) =>
			Effect.flatMap(CurrentAuthSession, ({ sessionId }) => {
				const client = clientOf(sessionId);
				return toPromiseEffect(
					async () => {
						const message = input.initialMessage;
						const threadId = await bridge.launchThread({
							commandId: input.commandId,
							threadId: input.threadId,
							projectId: input.projectId,
							title: input.title,
							generateTitle: input.generateTitle === true,
							modelSelection: input.modelSelection,
							workspaceStrategy: input.workspaceStrategy,
							reuseExistingThread: input.reuseExistingThread,
							provenance: { createdBy: "user", creationSource: input.creationSource ?? "web" },
							client,
							initialMessage:
								message === undefined
									? undefined
									: {
											messageId: message.messageId,
											text: message.text,
											...(message.context === undefined ? {} : { context: message.context }),
											attachments: attachmentRecords(message.attachments),
										},
						});
						const { projection } = await bridge.projection(threadId);
						return { threadId: ThreadId.make(threadId), projection, resumed: false };
					},
					// The declared failure is `OrchestrationV2ThreadLaunchError`, and its payload names the project the client
					// asked about — the whole point of the field (design.md, Invariants).
					// T3 0.1.14: a launch whose thread id was taken says so, and T3's web app gives the draft a new thread id.
					(message, error) => new OrchestrationV2ThreadLaunchError({ commandId: input.commandId, projectId: input.projectId, message, ...(error instanceof ThreadIdTakenError ? { threadIdTaken: true as const } : {}), ...(error instanceof ThreadLaunchRefusedError && error.cause !== undefined ? { cause: error.cause } : {}) }),
				);
			}),
		// T3's scheduled tasks (`scheduled-tasks.ts`); a refusal is the contract's typed error, which the edit dialog
		// shows as a toast.
		// T3's `subscribeList`: subscribed before the snapshot, so no change falls between; then a fresh list per change.
		"scheduledTasks.subscribe": () =>
			Stream.unwrap(
				Effect.map(CurrentAuthSession, (currentSession) => {
					// Webhook URLs start agents; expose them only to operate-scoped sessions while keeping tasks readable.
					const withVisibleWebhookUrls = (result: ScheduledTaskListResult): ScheduledTaskListResult =>
						currentSession.scopes.includes(AuthOrchestrationOperateScope)
							? result
							: {
									...result,
									tasks: result.tasks.map(({ webhook: _webhook, ...task }) => task),
								};
					return fromListener<WsItem<"scheduledTasks.subscribe">>((emit) => {
						const stop = deps.scheduledTasks.onChange(() => emit(withVisibleWebhookUrls(deps.scheduledTasks.list())));
						emit(withVisibleWebhookUrls(deps.scheduledTasks.list()));
						return stop;
					});
				}),
			),
		"scheduledTasks.upsert": (input) => scheduled(async () => deps.scheduledTasks.upsert(input)),
		"scheduledTasks.setEnabled": (input) => scheduled(async () => deps.scheduledTasks.setEnabled(input)),
		"scheduledTasks.delete": (input) => scheduled(async () => deps.scheduledTasks.delete(input)),
		"scheduledTasks.runNow": (input) => scheduled(async () => ({ task: (await deps.scheduledTasks.runNow(input)).task })),
		"scheduledTasks.rotateWebhookToken": (input) => scheduled(async () => deps.scheduledTasks.rotateWebhookToken(input)),
		"scheduledTasks.listWebhookDeliveries": (input) => scheduled(async () => deps.scheduledTasks.listWebhookDeliveries(input)),
		"scheduledTasks.getWebhookDelivery": (input) => scheduled(async () => deps.scheduledTasks.getWebhookDelivery(input)),
		[`orchestration.dispatchCommand`]: dispatch,
		// T3's command-palette / sidebar thread search, answered from the host's conversations (design.md, replication
		// rule). The client validates the query (2..200) and limit; `limit` defaults to T3's 50. Since 0.1.14 a client may
		// limit it to `projectIds`.
		[`orchestration.searchThreads`]: (input) =>
			toPromiseEffect(
				() => bridge.searchThreads(input.query, input.limit ?? 50, input.projectIds),
				(message) => new OrchestrationSearchThreadsError({ message }),
			),
	};

	const terminal = deps.terminal;
	const terminalHandlers: WsHandlers = {
		"terminal.open": (input) => terminalCall(() => terminal.open(input)),
		"terminal.attach": (input) => terminalStream((emit) => terminal.attach(input, emit)),
		"terminal.observe": (input) => terminalStream((emit) => terminal.observe(input, emit)),
		"terminal.write": (input) => terminalCall(() => terminal.write(input)),
		"terminal.resize": (input) => terminalCall(() => terminal.resize(input)),
		"terminal.clear": (input) => terminalCall(() => terminal.clear(input)),
		"terminal.close": (input) => terminalCall(() => terminal.close(input)),
		subscribeTerminalMetadata: () => fromListener((emit) => terminal.subscribeMetadata(emit)),
	};
	Object.assign(handlers, terminalHandlers);

	if (deps.preview !== undefined) {
		const preview = deps.preview;
		const previewHandlers: WsHandlers = {
			"preview.open": (input) => previewCall(async () => preview.open(input)),
			"preview.resize": (input) => previewCall(() => preview.resize(input)),
			"preview.adjust": (input) => previewCall(() => preview.adjust(input)),
			"preview.close": (input) => previewCall(() => preview.close(input)),
			"preview.list": (input) => Effect.sync(() => preview.list(input.threadId)),
			"preview.clearProfile": () => Effect.sync(() => preview.clearProfile()),
			"preview.reportProfiles": () => Effect.sync(() => preview.reportProfiles()),
			"preview.reportStatus": (input) => previewCall(() => preview.reportStatus(input)),
			subscribePreviewEvents: () => fromListener<WsItem<"subscribePreviewEvents">>((emit) => preview.subscribe(emit)),
		};
		Object.assign(handlers, previewHandlers);
	}

	const all: Record<string, (payload: Any) => Any> = {};
	for (const [tag, rpc] of WsRpcGroup.requests as unknown as Map<string, Any>) {
		const implemented = (handlers as Record<string, ((payload: Any) => Any) | undefined>)[tag];
		const stream = RpcSchema.isStreamSchema(rpc.successSchema);
		if (implemented !== undefined) {
			all[tag] = observe(tag, implemented, stream);
			continue;
		}
		// Every refusal names why, streams included: a stream that never ends leaves T3 waiting on a blank panel
		// (capabilities.md).
		all[tag] = () => {
			const started = now();
			noteStub(tag);
			const message = unsupportedMessage(tag);
			callSink(rpcLog?.onStubbed, { method: tag, kind: stream ? "stream" : "request", reason: message, durationMs: elapsed(started) });
			return stream ? Stream.die(new CommandError(message)) : Effect.die(new CommandError(message));
		};
	}

	const handlersLayer = (WsRpcGroup as Any).toLayer(all) as Layer.Layer<never>;
	// T3's per-method authorization (`auth/RpcAuthorization.ts`, vendored): every call needs its scope, checked against the
	// socket's session before the handler runs, and refused with the contract's `EnvironmentAuthorizationError`.
	const authorization = Layer.unwrap(Effect.map(CurrentAuthSession, ({ scopes }) => RpcAuthorization.layer(scopes as AuthEnvironmentScope[]))) as unknown as Layer.Layer<never>;
	return Layer.merge(handlersLayer, authorization);
}
