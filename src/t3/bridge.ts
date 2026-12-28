// The T3 view over the host's threads: the threads layer (`../threads.ts`) for every write, the directory and the shell,
// and one `ThreadView` per open thread (`thread-view.ts`: its head watch, projection and stream). Commands land here.
import { randomUUID } from "node:crypto";
import { checkImageData, imageRefusal } from "./image-check.ts";
import { expandEnvHome } from "./browse.ts";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { DateTime } from "effect";
import { isSlashCommand } from "@t3tools/shared/composerTrigger";
import type {
	OrchestrationMessageContext,
	OrchestrationProjectShell,
	OrchestrationSearchThreadsResult,
	OrchestrationV2ShellSnapshot,
	OrchestrationV2ThreadProjection,
	OrchestrationV2ThreadShell,
	OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import type { Project } from "../config.ts";
import { ProjectConflict, ProjectIdConflict, ProjectWorkspaceMissing, ProjectWorkspaceNotCreatable, ProjectWorkspaceNotDirectory } from "../registry.ts";
import { claimScratchThreadFolder, ensureScratchProject, isScratchRoot, SCRATCH_PROJECT_ICON } from "../scratch.ts";
import { type Provenance, type Spawn, type SummaryRun, type Thread, type ThreadLineage, type ThreadRecord, type Threads, USER_WEB } from "../threads.ts";
import type { PendingContext, ThreadOrigin } from "../threads.ts";
import type { AttachmentRecord, Attachments, KeptAttachment } from "./attachments.ts";
import type { BridgeConfig } from "./config.ts";
import { type AgentChange, type ConversationId, type Extension, LiveDoc, type RegistryReader, type TaskGraph, type TaskGraphWatch, type ToolTaskInput } from "@earendil-works/pi-durable";
import type { Models, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { JsonValue } from "@earendil-works/chord/json";
import type { Logger } from "./logging.ts";
import type { WsSuccess } from "./ws-types.ts";
import { ProjectId, ThreadId, withMessageSenderNote } from "@t3tools/contracts";
import type { BridgeCore } from "./bridge-core.ts";
import { IdleCompaction } from "./idle-compaction.ts";
import { ProviderLimits, type RecoveryUpdate } from "./provider-limits.ts";
import { SidebarState } from "./sidebar-state.ts";
import { RESTART_STOP_MESSAGE, Stops } from "./stops.ts";
import { plainResultsExtension, type StopBy } from "./plain-results.ts";
import { PRIORITIES, type Priority, priorityChoice, priorityExtension, takesPriority, threadPriority } from "./priority.ts";
import { ThreadCommands } from "./thread-commands.ts";
import { ThreadTitles } from "./thread-titles.ts";
import { type LiveCall, UserInputRequests } from "./user-input.ts";
import { ApprovalRequests } from "./approvals.ts";
import { type ContentBlock, type ConversationView, type EntryRecord, type ModelRef, splitSlug, thinkingOf } from "./model-types.ts";
import type { TextGenerationModel } from "./title-thread.ts";
import { type ChildCard, type ProjectionResult, projectThread, type ThreadMeta, PROVIDER_INSTANCE_ID, SILENT_REPLY } from "./projection.ts";
import { MERGE_BACK_ROW, SIDE_CHAT_ROW, mergeBackContext, ownRuns, sideChatNote } from "./side-chats.ts";
import { type ShellItem, type ShellResumePlan, trimShellSnapshot } from "./shell-stream.ts";
import { USER_ENTRY_KINDS } from "./runs.ts";
import { type LogEntry, logEntry } from "./thread-log.ts";
import type { AgentSearchFilter } from "./agent-search.ts";
import { SCHEDULED_MESSAGE_ID } from "./scheduled-message.ts";
import { HostError, messageOf } from "../host-errors.ts";
import type { HostCommandClient } from "./host-command.ts";
import type { MessageOrigin } from "./message-origin.ts";
import { undoTarget } from "./undo.ts";

import { CommandError, ThreadIdTakenError, ThreadLaunchRefusedError } from "./errors.ts";
import { MessageContexts } from "./message-contexts.ts";
import { ThreadNavigator } from "./thread-navigator.ts";
import { memoryReport } from "./memory-report.ts";
import { queuedCommand, QueuedCommands } from "./queued-commands.ts";
import { PromptProcessing, type PromptProcessingStart } from "./prompt-processing.ts";
import { type ProviderPromptProgress, isLlamaProviderEvent, promptProgressOf, promptProgressOutput, promptProgressTitle, promptProgressVisible } from "./provider-progress.ts";
import { Automations } from "./automations.ts";
import { PreviewThemes } from "./html-render.ts";
import { HostPressureFeed } from "./host-pressure.ts";
import { awaitsChildren, isActiveRun, isActiveShell } from "./reports.ts";
import { type CatalogEntry, type StreamUpdate, ThreadView, type ThreadViewHost } from "./thread-view.ts";

export { CommandError, ThreadIdTakenError, ThreadLaunchRefusedError, type StreamUpdate };

/** T3's refusal of a `reuseExistingThread` launch onto a thread that is not empty, active and in the launch's project. */
const NOT_REUSABLE = "Only an empty active thread in the target project can change workspace during launch.";


/** Rebind the context's attachment ids to the adopted copies, so its inline image/file references keep resolving
 * after the client deletes the pending upload. */
function rebindContext(
	context: OrchestrationMessageContext | undefined,
	before: readonly AttachmentRecord[] | undefined,
	after: readonly AttachmentRecord[] | undefined,
): OrchestrationMessageContext | undefined {
	if (context === undefined || before === undefined || after === undefined) return context;
	const ids = new Map(before.map((attachment, index) => [attachment.id, after[index]?.id ?? attachment.id]));
	return {
		version: 1,
		records: context.records.map((record) =>
			"attachmentId" in record ? { ...record, attachmentId: ids.get(record.attachmentId) ?? record.attachmentId } : record,
		),
	};
}

/** The image blocks a prompt carries, gated on the model's capabilities: ONLY a model whose catalog `input` includes
 * "image" receives the bytes; a model that does not (or one absent from the catalog) gets the text alone — the
 * attachment is still recorded on the entry for display. pi-ai accepts image content only for image-input models. */
export function selectImageBlocks(
	catalog: readonly { provider: string; modelId: string; input: string[] }[],
	model: { provider: string; modelId: string } | null,
	attachments: readonly AttachmentRecord[] | undefined,
	read: (attachmentId: string) => { data: string; mimeType: string } | null,
): ContentBlock[] | undefined {
	if (attachments === undefined || attachments.length === 0) return undefined;
	const entry = model === null ? undefined : catalog.find((m) => m.provider === model.provider && m.modelId === model.modelId);
	if (entry === undefined || !entry.input.includes("image")) return undefined;
	const blocks: ContentBlock[] = [];
	for (const attachment of attachments) {
		if (attachment.type === "file") continue;
		const image = read(attachment.id);
		if (image === null) continue;
		// Only an image a provider can read goes inline (`image-check.ts`); a broken one is named instead, so the model
		// knows, and one image never stops the thread.
		const verdict = checkImageData(image.data);
		blocks.push(
			verdict.ok
				? { type: "image", data: image.data, mimeType: verdict.mimeType }
				: ({ type: "text", text: imageRefusal(`${attachment.name}: ${verdict.reason}`), hidden: true } as ContentBlock),
		);
	}
	return blocks.length === 0 ? undefined : blocks;
}

/**
 * T3's `withMessageSenderNote`: who sent a message no person typed in the chat (a scheduled task, another thread's
 * agent, an agent through T3's tools), in a line the model reads with it. A hidden block after the text, so T3 shows
 * the message as it was sent. A scheduled task's message names the task in its id (`SCHEDULED_MESSAGE_ID`). None for
 * a message that starts with a slash command or a skill mention, which T3 sends as it is.
 */
function senderNote(provenance: Provenance, messageId: string, text: string): ContentBlock | undefined {
	const scheduledTaskId = SCHEDULED_MESSAGE_ID.exec(messageId)?.[1];
	const message = { ...provenance, ...(scheduledTaskId === undefined ? {} : { scheduledTaskId }) } as Parameters<typeof withMessageSenderNote>[0];
	if (withMessageSenderNote(message, text) === text) return undefined;
	const note = withMessageSenderNote(message, "");
	return { type: "text", text: scheduledTaskId === undefined ? note : `${note}\n${SILENT_NOTE}`, hidden: true };
}

/**
 * Said with a scheduled task's prompt, after T3's sender note: nobody asked for this run just now, so the agent may end
 * it silently (`endsSilent`). Any run may end so; a scheduled one is where it is offered.
 */
const SILENT_NOTE = `[If this run finds nothing the user needs to see, make the last line of your reply the single word ${SILENT_REPLY}: the thread then finishes without notifying them.]`;

const THINKING_LEVELS: readonly string[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** What the thread tools hear of a thread's outside world (`Bridge.onOutside`): a Stop of the thread (a person's, or
 * T3's `t3_thread_interrupt` with `stop`), before it takes effect, and who asked; and a message sent from outside
 * them, before it is sent. */
export interface OutsideListener {
	readonly stopped?: (threadId: string, by: StopBy) => void;
	/** `writesMessage`: the message is written and starts or joins a run (not a Resume, which writes none, nor a note).
	 * Answers what to do once the send has ended, either way. */
	readonly message?: (message: { readonly threadId: string; readonly messageId: string; readonly text: string; readonly provenance: Provenance; readonly writesMessage: boolean }) => Promise<((sent: boolean) => Promise<void>) | undefined>;
}

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** The shell change log kept for cursor resumes: bounded like T3's replay budget. */
const SHELL_LOG_MAX_ITEMS = 1_000;
const SHELL_LOG_MAX_BYTES = 8 * 1024 * 1024;

/** How a child's run can end (its card's settled statuses, as `Spawn.outcome` keeps them). */
const ENDED_RUN: ReadonlySet<string> = new Set(["completed", "failed", "interrupted", "cancelled"]);

/**
 * T3's `hasTitleSetBeforeFirstMessage` (0.1.11): a title someone chose before the first message, which that message's
 * `titleSeed` does not replace. A rename always counts. Otherwise a thread starts as "New thread", or with an agent's
 * placeholder (`<parent> thread 2`), or with the seed itself (the web app's launch), and any other title was chosen on
 * purpose; a fork or a side chat starts with a title its first message replaces.
 */
function titleSetBeforeFirstMessage(record: Pick<ThreadRecord, "title" | "titleRenamed" | "forkedFrom" | "lineage">, seed: string): boolean {
	if (record.titleRenamed === true) return true;
	const title = record.title.trim();
	return record.forkedFrom === null && record.lineage.sideChat !== true && title !== "" && title !== "New thread" && !/ thread \d+$/u.test(title) && title !== seed;
}

/** One `projects.mutate` payload, as the facet decoded it. */
export type ProjectMutation = {
	readonly type: "project.create" | "project.update" | "project.delete";
	readonly projectId: string;
	readonly commandId: string;
	readonly title?: string;
	readonly workspaceRoot?: string;
	readonly createWorkspaceRootIfMissing?: boolean;
	readonly force?: boolean;
};



/** How long Stop waits for its abort before it answers; the run's end follows on its own. */
const STOP_ADMIT_MS = 1_000;
/** How often the memory log is written (`Bridge.memory`); it is also written when a client disconnects. */
const MEMORY_LOG_MS = 30 * 60_000;
/** The prompt-reading row appears this long after the first nonzero upstream progress, so a short read never flashes. */
const PROMPT_PROGRESS_SHOW_DELAY_MS = 5_000;

/** In-memory prompt-processing record for one conversation's provider request. */
type PromptProcessingEntry = {
	readonly startedAt: number;
	readonly sessionId?: string;
	progress?: ProviderPromptProgress;
	/** When the row may first appear: the first nonzero progress time + delay. */
	visibleAt?: number;
	refreshTimer?: NodeJS.Timeout;
	showTimer?: NodeJS.Timeout;
};
/** Whether a provider host is known to be llama.cpp (for `return_progress` injection). */
type LlamaHostState = { state: "llama" | "unknown" | "probing"; probe?: Promise<void> };

function isProgressPayload(payload: unknown): payload is Record<string, unknown> {
	return typeof payload === "object" && payload !== null && !Array.isArray(payload) && (payload as Record<string, unknown>).stream === true;
}

/** llama.cpp's /props shape, which no other OpenAI-compatible server has. */
function isLlamaProps(props: unknown): boolean {
	if (typeof props !== "object" || props === null || Array.isArray(props)) return false;
	const record = props as Record<string, unknown>;
	return "default_generation_settings" in record || "model_alias" in record || "total_slots" in record;
}

export class Bridge {
	readonly config: BridgeConfig;
	readonly #store: Threads;
	readonly #models: Models;
	readonly #log: Logger;
	readonly #attachments: Attachments | undefined;
	readonly #views = new Map<string, ThreadView>();
	readonly #viewHost: ThreadViewHost;
	readonly #shellListeners = new Set<(item: ShellItem) => void>();
	/** The thread tools' part in what someone does to a thread from outside them (`orchestration.ts`). */
	readonly #outsideListeners = new Set<OutsideListener>();
	readonly #deletedListeners = new Set<(threadId: string) => void>();
	readonly #shells = new Map<string, OrchestrationV2ThreadShell>();
	/** The project ids last shown to clients, so a registry change emits the removed shells. */
	#projectIds = new Set<string>();
	readonly #commandResults = new Map<string, Promise<number>>();
	#directory: Thread[] = [];
	/** Settles once the directory is first loaded. */
	readonly #loaded = Promise.withResolvers<void>();
	/** The thread ids a launch holds until its first message is placed (`launchThread`): the launch's command, and its
	 * answer, which the same command sent again while it runs joins. */
	readonly #launching = new Map<string, { readonly commandId: string; readonly done: Promise<string> }>();
	#changeStop: (() => void) | undefined;
	#directoryBooted = false;
	#registryStop: (() => void) | undefined;
	#closed = false;
	#sequence = 0;
	/** Names this bridge run's shell cursors; a cursor with another id resumes only from a snapshot. */
	readonly shellEventLogId = randomUUID();
	readonly #shellLog: { readonly item: ShellItem; readonly bytes: number }[] = [];
	#shellLogBytes = 0;
	#shellLogFloor = 0;
	#startedAt = new Date().toISOString();
	/** A hold per running thread, keeping it open until its run ends: the bridge sees every run end (and the sidebar, T3's
	 * notifications and a parent's card with it) whether or not a client is looking. */
	readonly #runHolds = new Map<string, () => void>();
	/** The live tasks at the last task-graph frame. */
	#liveTasks = new Set<string>();
	#taskWatch: TaskGraphWatch | undefined;
	#settingsStop: (() => void) | undefined;
	/** What the bridge's parts are given of it (`bridge-core.ts`). */
	readonly #core: BridgeCore;
	readonly #limits: ProviderLimits;
	readonly #idle: IdleCompaction;
	readonly #titles: ThreadTitles;
	readonly #commands: ThreadCommands;
	readonly #stops: Stops;
	/** T3's sidebar commands (settle, archive, snooze, pin, …) and its settlement sweep. */
	readonly sidebar: SidebarState;
	/** The questions agents ask with `ask_user`, waiting for T3's answer (`runtime-request.respond`). */
	readonly userInput: UserInputRequests;
	/** The approvals a host's tools ask for (`approvals.ts`), waiting for T3's decision (`runtime-request.respond`). */
	readonly approvals: ApprovalRequests;
	#memoryTimer: NodeJS.Timeout | undefined;
	/** `/tree`: the tree of a thread's lines, and what its page posts to. */
	readonly navigator: ThreadNavigator;
	/** The commands that wait in the queue (`T3Attachment.queuedCommands`). */
	readonly queuedCommands = new QueuedCommands();
	/** Prompt processing, by conversation: request start, provider session id and upstream progress (in memory only). */
	readonly #promptProcessing = new Map<number, PromptProcessingEntry>();
	/** Persisted provider session ids of active generation requests, to route raw stream events. */
	readonly #promptSessions = new Map<string, number>();
	/** llama.cpp host detection: /props probe or stream proof (`return_progress` injection only for proven hosts). */
	readonly #llamaHosts = new Map<string, LlamaHostState>();
	/** Restores the raw Models.streamSimple after wrapping it to observe provider stream events. */
	#restoreModelsProgress: (() => void) | undefined;
	/** The provider request hooks (`T3Attachment.promptProcessing`). */
	readonly promptProcessing = new PromptProcessing({
		started: (input) => this.#promptProcessingStarted(input),
		ended: (conversationId) => this.#promptProcessingEnded(conversationId),
	});
	/** Automations: durable deterministic steps and model wakeups (`T3Attachment.automations`). */
	readonly automations: Automations;
	/** The themes of the clients that show each thread (`subscribeHtmlPreviewTheme`), which `html_preview` follows. */
	readonly previewThemes = new PreviewThemes();
	/** The load on the environment, from the integrator (`BridgeConfig.hostPressure`), for the config streams that ask. */
	readonly hostPressure: HostPressureFeed | undefined;
	/** Context for the model about each message, from the integrator (`T3Attachment.messageContext`). */
	readonly messageContexts: MessageContexts;

	constructor(config: BridgeConfig, log: Logger, store: Threads, models: Models, attachments?: Attachments) {
		this.config = config;
		this.#log = log;
		this.#store = store;
		this.#models = models;
		this.#attachments = attachments;
		this.#wrapModelsForProviderProgress();
		this.automations = new Automations(this, () => store.harness, config.env, log);
		this.hostPressure = config.hostPressure === undefined ? undefined : new HostPressureFeed(config.hostPressure, log);
		const bridge = this;
		this.#viewHost = {
			get harness() {
				return store.harness;
			},
			log,
			head: (threadId) => this.#thread(threadId)?.head,
			undos: (threadId) => this.#thread(threadId)?.undos ?? [],
			catalog: (): CatalogEntry[] =>
				this.#models.getModels().map((model) => ({
					provider: model.provider,
					modelId: model.id,
					input: [...model.input],
					contextWindow: model.contextWindow,
					...(model.promptCache === undefined ? {} : { promptCache: model.promptCache }),
					...(takesPriority(model) ? { priority: true as const } : {}),
				})),
			meta: (threadId, view) => this.#meta(threadId, this.#thread(threadId), view),
			nextSequence: () => bridge.nextSequence(),
			projected: (view, change) => this.#projected(view, change),
			// Answers shown in memory only belong to the visit: switching away from the thread and back starts clean.
			unwatched: (threadId) => {
				this.#commands.forget(threadId);
				const view = this.#views.get(threadId);
				if (view?.loaded === true) {
					view.recompute();
					view.flush();
				}
			},
		};
		this.navigator = new ThreadNavigator({
			store,
			log,
			attachments,
			env: config.env,
			show: (threadId, said) => this.#commands.show(threadId, this.#viewOf(threadId), said),
			moved: async (threadId, head) => void (await this.#viewOf(threadId).shows(head)),
		});
		this.#core = {
			config,
			log,
			store,
			navigator: this.navigator,
			closed: () => this.#closed,
			thread: (threadId) => this.#thread(threadId),
			threads: () => this.#directory,
			acquire: (threadId) => this.acquire(threadId),
			projection: (threadId) => this.projection(threadId),
			shell: (threadId) => this.#shellFor(threadId),
			view: (threadId) => this.#viewOf(threadId),
			republish: (threadId) => this.#republish(threadId),
			meta: (threadId, view) => this.#meta(threadId, this.#thread(threadId), view),
			children: (threadId) => this.#children(threadId),
			hasThread: (threadId) => this.hasThread(threadId),
			textGenerationModel: () => this.textGenerationModel(),
		};
		this.#idle = new IdleCompaction(this.#core);
		this.#titles = new ThreadTitles(this.#core);
		this.#commands = new ThreadCommands(this.#core);
		this.#stops = new Stops(this.#core);
		this.sidebar = new SidebarState(this.#core, this.#titles);
		this.#limits = new ProviderLimits(this.#core, this.sidebar);
		this.userInput = new UserInputRequests({
			harness: () => store.harness,
			liveCall: (threadId, callId) => this.liveCall(threadId, callId),
			...(attachments === undefined ? {} : { attachments }),
		});
		this.approvals = new ApprovalRequests({
			harness: () => store.harness,
			log,
			threadOf: (conversationId) => this.threadOf(conversationId)?.threadId,
			// A thread with a card waiting runs, so it is open; one that is not yet (a restart) shows its cards once it opens.
			recompute: (threadId) => this.#views.get(threadId)?.recompute(),
		});
		this.messageContexts = new MessageContexts({
			get harness() {
				return store.harness;
			},
			log,
			threadIdForConversation: (conversationId) => this.threadIdForConversation(conversationId),
			changed: (threadId) => this.#views.get(threadId)?.recompute(),
		});
	}

	/** The longest any model's provider keeps a prompt cache entry: a thread idle for longer has none left. */
	#longestCacheMs(): number {
		return 1000 * Math.max(0, ...this.#models.getModels().flatMap((model) => [model.promptCache?.short ?? 0, model.promptCache?.long ?? 0]));
	}

	start(): void {
		// The threads layer announces every committed change before the write returns: the directory is current after any
		// awaited write, with no read of its own.
		this.#changeStop = this.#store.onChange((threadIds) => this.#applyDirectory(threadIds));
		this.#memoryTimer = setInterval(() => this.#log.info("memory", this.memory()), MEMORY_LOG_MS);
		this.#memoryTimer.unref();
		void this.#store
			.load()
			.then(() => {
				this.#applyDirectory(undefined);
				void this.#watchRuns();
				void this.sidebar.sweep();
				this.#idle.armIdle(this.#longestCacheMs());
			})
			.catch((error: unknown) => this.#log.warn("the thread directory failed to load", { error: messageOf(error) }));
		this.sidebar.start();
		this.#settingsStop = this.config.settings.subscribe(() => this.#idle.armIdle(this.#longestCacheMs()));
		// A UI edit to the registry (add/remove/rename/move) lands here: removed ids emit a removal and every current
		// project shell is re-emitted — a client keys shells by id, so an unchanged re-emission is a no-op.
		this.#projectIds = new Set(this.#configured().map((project) => project.id));
		this.#registryStop = this.config.registry.subscribe(() => this.#onRegistryChange());
		this.#log.info("bridge started");
	}

	/** The directory changed (`changed`: these threads; `undefined`: the first load). Open threads whose head moved follow the
	 * new head; the changed threads are re-projected; removed ones emit their removal. */
	#applyDirectory(changed: ReadonlySet<string> | undefined): void {
		if (this.#closed) return;
		this.#directory = this.#store.snapshot();
		const touched = new Set(changed ?? this.#directory.map((thread) => thread.threadId));
		const live = new Map(this.#directory.map((thread) => [thread.threadId, thread]));
		for (const thread of this.#directory) {
			if (!touched.has(thread.threadId)) continue;
			this.#views.get(thread.threadId)?.moved(thread.head);
		}
		for (const threadId of touched) this.#limits.arm(threadId, live.get(threadId));
		this.#refreshShells(touched);
		if (!this.#directoryBooted) {
			this.#directoryBooted = true;
			this.#loaded.resolve();
		}
	}

	#onRegistryChange(): void {
		const current = this.#configured();
		const currentIds = new Set(current.map((project) => project.id));
		for (const id of [...this.#projectIds]) {
			if (currentIds.has(id)) continue;
			this.#emitShell({ kind: "project.removed", sequence: this.nextSequence(), projectId: ProjectId.make(id) });
		}
		for (const project of current) {
			this.#emitShell({ kind: "project.updated", sequence: this.nextSequence(), project: this.#projectShell(project) });
		}
		this.#projectIds = currentIds;
		this.#refreshShells();
	}
	/** Strictly increasing across restarts (clock-based) so clients never drop items as stale. */
	nextSequence(): number {
		this.#sequence = Math.max(this.#sequence + 1, Date.now());
		return this.#sequence;
	}

	// ---- projects ---------------------------------------------------------------------------------------------

	/** The folder of threads without a project (T3's `ServerConfig.scratchWorkspaceRoot`), when the host configured one. */
	get scratchRoot(): string | undefined {
		return this.config.scratchDir;
	}

	/**
	 * `projects.ensureScratch`, answered exactly as T3's server answers it (design.md, replication rule): re-make the
	 * folder, then find-or-create the project rooted at it, and answer its id. The client's `openScratch` atom then
	 * waits for the project in its own store — which is what a registry change emits over the shell stream. With no
	 * scratch dir configured the feature is off: refused with a message the UI shows.
	 */
	async ensureScratch(): Promise<{ readonly projectId: ProjectId }> {
		const root = this.config.scratchDir;
		if (root === undefined) throw new CommandError("This host has no Scratch folder (no scratch dir is configured).");
		const { projectId } = await ensureScratchProject(this.config.registry, root, this.config.env, this.config.context ?? BACKGROUND_CONTEXT);
		return { projectId: ProjectId.make(projectId) };
	}

	/** T3's `thread.workspace.move` (`thread-workspace.ts` checks first): the thread's project and folder, in one commit.
	 * The shell follows the record and an open thread its head's `cwd`, as every change of theirs does. */
	async moveThreadWorkspace(input: { readonly threadId: string; readonly projectId: string; readonly cwd: string; readonly expectedProjectId: string }): Promise<void> {
		await this.#store.moveWorkspace(input);
		this.#log.info("moved thread", { threadId: input.threadId, projectId: input.projectId, cwd: input.cwd });
	}

	/** T3's `ManagedProjectFolders.isScratchProject`: the project is rooted at the scratch dir. */
	isScratchProject(projectId: string): boolean {
		const root = this.config.scratchDir;
		const project = this.config.registry.list().find((p) => p.id === projectId);
		return root !== undefined && project !== undefined && isScratchRoot(project.cwd, root);
	}

	/** The registered projects (from the live registry), shaped for the shell. */
	#configured(): { id: string; title: string; path: string }[] {
		return this.config.registry.list().map((project) => ({ id: project.id, title: project.name, path: project.cwd }));
	}

	/** A project shell with the fixed fields T3 expects, stamped at the bridge's start time. The Scratch project carries
	 * T3's icon, derived from its root: this host stores no icons, so no stored choice can be overwritten. */
	#projectShell(project: { id: string; title: string; path: string }): OrchestrationProjectShell {
		return {
			id: project.id,
			title: project.title,
			workspaceRoot: project.path,
			repositoryIdentity: null,
			defaultModelSelection: null,
			...(this.config.scratchDir !== undefined && isScratchRoot(project.path, this.config.scratchDir) ? { projectIcon: SCRATCH_PROJECT_ICON } : {}),
			scripts: [],
			createdAt: this.#startedAt,
			updatedAt: this.#startedAt,
		} as unknown as OrchestrationProjectShell;
	}

	projects(): OrchestrationProjectShell[] {
		return this.#configured().map((p) => this.#projectShell(p));
	}

	/** Every project as the contract's `Project` record (`GET /api/projects`). */
	projectRecords(): WsSuccess<"projects.mutate">[] {
		return this.config.registry.list().map((entry) => this.#projectResult(entry, null));
	}

	/**
	 * One project mutation, answered from the state — no receipt store (design.md, Invariants).
	 */
	mutateProject(mutation: ProjectMutation): Promise<WsSuccess<"projects.mutate">> {
		return this.#applyMutation(mutation);
	}

	async #applyMutation(mutation: ProjectMutation): Promise<WsSuccess<"projects.mutate">> {
		switch (mutation.type) {
			case "project.create": {
				if (mutation.workspaceRoot === undefined) throw new CommandError("A project needs a workspace root (a folder path).");
				const root = await this.#workspaceRoot(mutation.workspaceRoot);
				await this.#ensureWorkspaceRoot(root, mutation.createWorkspaceRootIfMissing === true);
				// Honor the id the client minted; the registry derives from the normalized path for everything else (design.md, IDs).
				const added = await this.#createProject(mutation.title, root, mutation.projectId);
				return this.#projectResult(added, null);
			}
			case "project.update": {
				// A move names a new root: T3 normalizes an update's root WITHOUT creating it (`ProjectService.update`).
				const root = mutation.workspaceRoot === undefined ? undefined : await this.#workspaceRoot(mutation.workspaceRoot);
				if (root !== undefined) await this.#ensureWorkspaceRoot(root, false);
				const updated = await this.config.registry.update(mutation.projectId, {
					...(mutation.title === undefined ? {} : { title: mutation.title }),
					...(root === undefined ? {} : { path: root }),
				});
				return this.#projectResult(updated, null);
			}
			case "project.delete": {
				const entry = this.config.registry.list().find((project) => project.id === mutation.projectId);
				if (entry === undefined) throw new CommandError(`Project ${mutation.projectId} was not found.`);
				const targets = this.#directory.filter((thread) => thread.projectId === mutation.projectId);
				if (targets.length > 0 && mutation.force !== true) throw new CommandError(`Project ${mutation.projectId} is not empty.`);
				// Drop the threads FIRST (aborts each head, then removes the pointer), then the entry: files on disk are never
				// part of this operation (design.md, Invariants).
				// A thread deleted meanwhile (with its parent: `deleteThread` takes subagents and side chats along) or moved is
				// passed over, as T3's `deleteChildThread` does. Asked of the store, which is current after each delete.
				const stillHere = async (threadId: string) => (await this.#store.thread(threadId))?.projectId === mutation.projectId;
				for (const thread of targets) if (await stillHere(thread.threadId)) await this.deleteThread(thread.threadId);
				await this.config.registry.remove(mutation.projectId);
				// Drain late arrivals: read the document (current after each awaited delete) until it shows no rows under
				// the id. Rows landing from `registry.remove` onward are refused by the commit-time FK check, so the drain
				// terminates (design.md, Invariants).
				for (;;) {
					const late = (await this.#store.list()).filter((thread) => thread.projectId === mutation.projectId);
					if (late.length === 0) break;
					for (const entry of late) if (await stillHere(entry.threadId)) await this.deleteThread(entry.threadId);
				}
				return this.#projectResult(entry, new Date().toISOString());
			}
		}
	}

	/**
	 * Register a project, answering a RETRY honestly: a create whose minted id AND path both name a stored entry is the
	 * command whose commit landed and whose ack the client never saw, so the stored entry is the answer — the state is the
	 * dedup record, and this survives a restart. Anything else is the registry's own conflict (design.md, Invariants).
	 */
	async #createProject(title: string | undefined, workspaceRoot: string, clientId: string | undefined): Promise<Project> {
		try {
			return await this.config.registry.add(title, workspaceRoot, { ...(clientId === undefined ? {} : { clientId }) });
		} catch (error) {
			if (!(error instanceof ProjectConflict) && !(error instanceof ProjectIdConflict)) throw error;
			const minted = clientId?.trim();
			if (minted === undefined || minted === "") throw error;
			const cwd = this.config.registry.resolvePath(workspaceRoot);
			const stored = this.config.registry.list().find((project) => project.id === minted && project.cwd === cwd);
			if (stored === undefined) throw error;
			return stored;
		}
	}

	/**
	 * A workspace root as T3's `normalizeWorkspaceRoot` reads it: trimmed, `~` expanded, resolved. `~` is the execution
	 * environment's home (the picker's own `~/`), not this host's.
	 */
	async #workspaceRoot(path: string): Promise<string> {
		const trimmed = path.trim();
		const expanded = await expandEnvHome(this.config.env, trimmed, this.config.context ?? BACKGROUND_CONTEXT);
		if (expanded === undefined) throw new CommandError(`Cannot expand ${trimmed}: the environment did not say its home directory.`);
		return this.config.registry.resolvePath(expanded);
	}

	/**
	 * Validate (and when asked, create) a workspace root with T3's own checks, every failure BEFORE the registry stores
	 * anything (design.md, Invariants).
	 */
	async #ensureWorkspaceRoot(path: string, createIfMissing: boolean): Promise<void> {
		const env = this.config.env;
		const context = this.config.context ?? BACKGROUND_CONTEXT;
		const canonical = await env.canonicalPath(path, context);
		const found = canonical.ok ? await env.fileInfo(canonical.value, context) : canonical;
		if (found.ok) {
			if (found.value.kind !== "directory") throw new ProjectWorkspaceNotDirectory(path);
			return;
		}
		if (found.error.code === "not_directory") throw new ProjectWorkspaceNotDirectory(path);
		if (found.error.code !== "not_found") throw new ProjectWorkspaceNotCreatable(path, found.error);
		if (!createIfMissing) throw new ProjectWorkspaceMissing(path);
		const made = await env.createDir(path, { recursive: true }, context);
		if (!made.ok) throw new ProjectWorkspaceNotCreatable(path, made.error);
	}

	/** A T3 `Project` for a mutation's result. Only the fields a paired client reads are set; the rest are the shell's nulls. */
	#projectResult(project: { id: string; name: string; cwd: string }, deletedAt: string | null): WsSuccess<"projects.mutate"> {
		return {
			id: ProjectId.make(project.id),
			title: project.name,
			workspaceRoot: project.cwd,
			repositoryIdentity: null,
			defaultModelSelection: null,
			scripts: [],
			createdAt: this.#startedAt,
			updatedAt: new Date().toISOString(),
			deletedAt,
		};
	}

	// ---- shell ------------------------------------------------------------------------------------------------

	#thread(threadId: string): Thread | undefined {
		return this.#directory.find((thread) => thread.threadId === threadId);
	}

	/** Does this host know the thread? A thread absent from the threads document is the typed not-found on every path
	 * (design.md, Invariants): REST 404, WS the contract's typed error. */
	hasThread(threadId: string): boolean {
		return this.#thread(threadId) !== undefined;
	}

	/** Resolves once the thread list has loaded. */
	loaded(): Promise<void> {
		return this.#loaded.promise;
	}

	threadProjectId(threadId: string): string | undefined {
		return this.#thread(threadId)?.projectId;
	}

	#meta(threadId: string, thread: Thread | undefined, state: ThreadView | undefined): ThreadMeta {
		// The FK is the only lookup: an unregistered `projectId` is reported as it is, with NO invented project, and no row
		// exists without a registered project (design.md, IDs), so this resolves.
		const project = thread === undefined ? undefined : this.#configured().find((candidate) => candidate.id === thread.projectId);
		// A conversation runs where its own `pi.agent.cwd` says: a Scratch thread's folder of its own, every other thread
		// its project's root (the same value, recorded per conversation). Absent a loaded view, the project's root.
		const agentCwd = state?.view?.docs["pi.agent"]?.cwd;
		const cwd = agentCwd ?? project?.path ?? "";
		const model: ModelRef | null = state?.configuration?.model ?? state?.view?.docs["pi.agent"]?.model ?? null;
		const thinkingLevel = state?.configuration?.thinkingLevel ?? state?.view?.docs["pi.agent"]?.thinkingLevel;
		const stop = this.#stops.of(threadId, state);
		const shown = this.#commands.shown(threadId);
		const approvals = this.approvals.shown(threadId);
		const conversationId = state?.conversationId ?? thread?.head;
		const promptProcessing = conversationId === undefined ? undefined : this.#promptProcessingSnapshot(conversationId, state?.view?.docs["pi.live"]);
		const listed = model === null ? undefined : state?.catalog.find((entry) => entry.provider === model.provider && entry.modelId === model.modelId);
		return {
			threadId,
			projectId: project?.id ?? thread?.projectId ?? "",
			title: thread?.title || "New thread",
			cwd,
			...(project === undefined ? {} : { projectPath: project.path }),
			createdAt: thread?.createdAt ?? Date.now(),
			updatedAt: thread?.summary?.updatedAt ?? thread?.createdAt ?? Date.now(),
			...(thread?.summary === undefined ? {} : { summary: thread.summary }),
			model,
			...(this.config.maxRetries === undefined ? {} : { maxRetries: this.config.maxRetries }),
			...(this.config.promptUpdateTitle === undefined ? {} : { promptUpdateTitle: this.config.promptUpdateTitle }),
			...(this.messageContexts.pending.size === 0 ? {} : { pendingContexts: this.messageContexts.pending }),
			...(thinkingLevel === undefined ? {} : { thinkingLevel }),
			// Reported where the thread's model offers the option, as T3's client keeps only the options a model declares.
			...(thread?.priority === undefined || listed?.priority !== true ? {} : { priority: thread.priority }),
			...(listed === undefined ? {} : { contextWindow: listed.contextWindow, ...(listed.promptCache === undefined ? {} : { promptCache: listed.promptCache }) }),
			...(thread === undefined
				? {}
				: {
						createdBy: thread.createdBy,
						creationSource: thread.creationSource,
						lineage: thread.lineage,
						forkedFrom: thread.forkedFrom,
						...(thread.forkEntryId === undefined ? {} : { forkEntryId: thread.forkEntryId }),
					}),
			...(thread?.settledOverride === undefined ? {} : { settledOverride: thread.settledOverride }),
			...(thread?.settledAt === undefined ? {} : { settledAt: thread.settledAt }),
			...(thread?.unsettledAt === undefined ? {} : { unsettledAt: thread.unsettledAt }),
			...(thread?.pinnedAt === undefined ? {} : { pinnedAt: thread.pinnedAt }),
			...(thread?.pinOrderKey === undefined ? {} : { pinOrderKey: thread.pinOrderKey }),
			...(thread?.activeOrderKey === undefined ? {} : { activeOrderKey: thread.activeOrderKey }),
			...(thread?.lastVisitedAt === undefined ? {} : { lastVisitedAt: thread.lastVisitedAt }),
			...(thread?.opens === undefined ? {} : { opens: thread.opens }),
			...(thread?.autoSettleDisabledAt === undefined ? {} : { autoSettleDisabledAt: thread.autoSettleDisabledAt }),
			...(thread?.archivedAt === undefined ? {} : { archivedAt: thread.archivedAt }),
			...(thread?.tags === undefined ? {} : { tags: thread.tags }),
			...(thread?.snoozedUntil === undefined ? {} : { snoozedUntil: thread.snoozedUntil }),
			...(thread?.snoozedAt === undefined ? {} : { snoozedAt: thread.snoozedAt }),
			...(thread?.lastSnoozeWakeAt === undefined ? {} : { lastSnoozeWakeAt: thread.lastSnoozeWakeAt }),
			...(thread?.rollback === undefined ? {} : { rollback: thread.rollback }),
			...(thread?.limitRecovery === undefined ? {} : { limitRecovery: thread.limitRecovery }),
			children: this.#children(threadId),
			running: state?.view?.docs["pi.live"]?.run !== undefined,
			...(stop === undefined ? {} : { stop }),
			...(shown === undefined ? {} : { shown }),
			...(approvals === undefined ? {} : { approvals }),
			...(promptProcessing === undefined ? {} : { promptProcessing }),
			titleRegeneration: this.#titles.pending(threadId),
			lastTitleRegeneration: this.#titles.lastOutcome(threadId),
		};
	}

	#waitingForFirstOutput(live: ConversationView["docs"]["pi.live"]): boolean {
		return (
			live?.run !== undefined &&
			live.generation !== undefined &&
			live.generation.message === undefined &&
			live.generation.retry === undefined &&
			live.generation.deferred === undefined
		);
	}

	/** The prompt-processing status of a conversation: only when an upstream percentage has arrived and the prompt is still being read. */
	#promptProcessingSnapshot(
		conversationId: number,
		live: ConversationView["docs"]["pi.live"],
	): { readonly startedAt: number; readonly title: string; readonly output: string } | undefined {
		if (!this.#waitingForFirstOutput(live)) return undefined;
		const entry = this.#promptProcessing.get(conversationId);
		const progress = entry?.progress;
		if (entry === undefined || progress === undefined || !promptProgressVisible(progress) || entry.visibleAt === undefined || Date.now() < entry.visibleAt) return undefined;
		return { startedAt: entry.startedAt, title: promptProgressTitle(progress), output: promptProgressOutput(progress) };
	}

	/** A provider request is about to be sent (generation hook `beforeProviderRequest`): restart its progress record. */
	async #promptProcessingStarted(input: PromptProcessingStart): Promise<unknown | undefined> {
		const prior = this.#promptProcessing.get(input.conversationId);
		if (prior?.refreshTimer !== undefined) clearTimeout(prior.refreshTimer);
		if (prior?.showTimer !== undefined) clearTimeout(prior.showTimer);
		const hadRow = prior?.progress !== undefined && prior.progress.percent < 1;
		const entry: PromptProcessingEntry = {
			startedAt: Date.now(),
			...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
		};
		this.#promptProcessing.set(input.conversationId, entry);
		if (input.sessionId !== undefined) this.#promptSessions.set(input.sessionId, input.conversationId);
		if (hadRow) this.#refreshPromptProcessingViews(input.conversationId);
		// llama.cpp reports prompt reading progress only when asked to (`return_progress`). Only proven hosts get the field;
		// probes are cached per host and bounded so a normal provider request is not held behind an unresolved probe.
		const payload = input.payload;
		if (!isProgressPayload(payload)) return undefined;
		if (!(await this.#isLlamaHost(input.model))) return undefined;
		if (payload.return_progress === true) return undefined;
		return { ...payload, return_progress: true };
	}

	/** A raw provider stream event from the wrapped model stream: parse upstream progress and route it to its conversation. */
	#promptProcessingProviderEvent(sessionId: string, eventModel: unknown, event: unknown): void {
		const base = this.#modelLlamaBase(eventModel);
		if (base !== undefined && isLlamaProviderEvent(event)) this.#markLlamaHost(base);
		const conversationId = this.#promptSessions.get(sessionId);
		if (conversationId === undefined) return;
		const entry = this.#promptProcessing.get(conversationId);
		if (entry === undefined || entry.sessionId !== sessionId) return;
		const progress = promptProgressOf(event);
		// Ignore a 0% report: it arrives before upstream reports how many tokens need reading. A 100% report is kept so the row disappears.
		if (progress === undefined || (!promptProgressVisible(progress) && progress.percent < 1)) return;
		entry.progress = progress;
		if (progress.percent < 1 && entry.visibleAt === undefined) {
			entry.visibleAt = Date.now() + PROMPT_PROGRESS_SHOW_DELAY_MS;
			entry.showTimer = setTimeout(() => {
				const current = this.#promptProcessing.get(conversationId);
				if (current !== entry) return;
				entry.showTimer = undefined;
				this.#refreshPromptProcessingViews(conversationId);
			}, PROMPT_PROGRESS_SHOW_DELAY_MS);
			entry.showTimer.unref();
		} else if (progress.percent >= 1 && entry.showTimer !== undefined) {
			clearTimeout(entry.showTimer);
			entry.showTimer = undefined;
		}
		if (entry.refreshTimer === undefined) {
			entry.refreshTimer = setTimeout(() => {
				const current = this.#promptProcessing.get(conversationId);
				if (current !== entry) return;
				entry.refreshTimer = undefined;
				this.#refreshPromptProcessingViews(conversationId);
			}, 30);
			entry.refreshTimer.unref();
		}
	}

	#promptProcessingEnded(conversationId: number): void {
		const entry = this.#promptProcessing.get(conversationId);
		if (entry?.refreshTimer !== undefined) clearTimeout(entry.refreshTimer);
		if (entry?.showTimer !== undefined) clearTimeout(entry.showTimer);
		this.#promptProcessing.delete(conversationId);
		if (entry?.sessionId !== undefined && this.#promptSessions.get(entry.sessionId) === conversationId) {
			this.#promptSessions.delete(entry.sessionId);
		}
		if (entry?.progress !== undefined) this.#refreshPromptProcessingViews(conversationId);
	}

	/** Recompute open views of a conversation so a progress row appears/updates/disappears without waiting for a transcript write. */
	#refreshPromptProcessingViews(conversationId: number): void {
		for (const view of this.#views.values()) {
			if (view.conversationId === conversationId && view.loaded) view.recompute();
		}
	}

	/** Wrap the raw Models.streamSimple so pi-ai's raw provider stream chunks reach prompt processing. The same Models
	 * object underlies pi-durable's model proxy wrappers, so the patched method is what generation requests call. */
	#wrapModelsForProviderProgress(): void {
		const target = this.#models as unknown as { streamSimple?: (...args: unknown[]) => unknown };
		const original = target.streamSimple;
		if (typeof original !== "function") return;
		const wrapped = (...args: unknown[]) => {
			const model = args[0];
			const context = args[1];
			const options = args[2];
			if (typeof options !== "object" || options === null || Array.isArray(options)) {
				return original.call(target, ...args);
			}
			const record = options as Record<string, unknown>;
			const sessionId = typeof record.sessionId === "string" ? record.sessionId : undefined;
			if (sessionId === undefined) return original.call(target, ...args);
			const previous = record.onProviderStreamEvent;
			const onProviderStreamEvent = async (event: unknown, eventModel: unknown) => {
				if (typeof previous === "function") await (previous as (event: unknown, model: unknown) => void | Promise<void>)(event, eventModel);
				try {
					this.#promptProcessingProviderEvent(sessionId, eventModel, event);
				} catch (error) {
					this.#log.warn("a provider prompt-progress event could not be recorded", { error: String(error) });
				}
			};
			return original.call(target, model, context, { ...record, onProviderStreamEvent });
		};
		try {
			target.streamSimple = wrapped;
			this.#restoreModelsProgress = () => {
				if (target.streamSimple === wrapped) target.streamSimple = original;
			};
		} catch (error) {
			this.#log.warn("provider prompt progress is off: Models.streamSimple could not be wrapped", { error: String(error) });
		}
	}

	/** The normalized base URL of an OpenAI-completions model (llama.cpp's API), or undefined for other APIs. */
	#modelLlamaBase(model: unknown): string | undefined {
		if (typeof model !== "object" || model === null || Array.isArray(model)) return undefined;
		const record = model as Record<string, unknown>;
		if (record.api !== "openai-completions") return undefined;
		const baseUrl = record.baseUrl;
		if (typeof baseUrl !== "string" || baseUrl.trim() === "") return undefined;
		return baseUrl.trim().replace(/\/+$/, "");
	}

	#markLlamaHost(base: string): void {
		if (this.#llamaHosts.get(base)?.state !== "llama") this.#llamaHosts.set(base, { state: "llama" });
	}

	/** Whether this host is proven llama.cpp. Probes `/props` with model auth; an unresolved probe only blocks 500 ms. */
	async #isLlamaHost(model: unknown): Promise<boolean> {
		const base = this.#modelLlamaBase(model);
		if (base === undefined) return false;
		const current = this.#llamaHosts.get(base);
		if (current?.state === "llama") return true;
		if (current?.state === "unknown") return false;
		const probe = this.#probeLlamaHost(base, model);
		let timer: NodeJS.Timeout | undefined;
		const timeout = new Promise<boolean>((resolve) => {
			timer = setTimeout(() => resolve(false), 500);
			timer.unref();
		});
		await Promise.race([probe.then(() => true, () => false), timeout]);
		if (timer !== undefined) clearTimeout(timer);
		return this.#llamaHosts.get(base)?.state === "llama";
	}

	#probeLlamaHost(base: string, model: unknown): Promise<void> {
		const current = this.#llamaHosts.get(base);
		if (current?.state === "llama" || current?.state === "unknown") return Promise.resolve();
		if (current?.probe !== undefined) return current.probe;
		const entry: LlamaHostState = { state: "probing" };
		let answered = false;
		const probe = (async () => {
			const headers: Record<string, string> = {};
			try {
				const auth = await this.#models.getAuth(model as never);
				if (auth !== undefined) {
					let hasAuthorization = false;
					for (const [name, value] of Object.entries(auth.auth.headers ?? {})) {
						if (typeof value === "string") {
							headers[name] = value;
							if (name.toLowerCase() === "authorization") hasAuthorization = true;
						}
					}
					if (auth.auth.apiKey !== undefined && !hasAuthorization) headers.Authorization = `Bearer ${auth.auth.apiKey}`;
				}
			} catch {
				// No resolved auth: the probe still tries without it.
			}
			const root = base.replace(/\/v1$/, "");
			const candidates = [...new Set([`${root}/props`, `${base}/props`])];
			for (const url of candidates) {
				try {
					const response = await fetch(url, { headers, signal: AbortSignal.timeout(2_000) });
					if (response.status >= 500) continue;
					answered = true;
					if (!response.ok) continue;
					const props: unknown = await response.json();
					if (isLlamaProps(props)) {
						this.#markLlamaHost(base);
						return;
					}
				} catch {
					// Unreachable or not llama.cpp; the stream events can still prove the host later.
				}
			}
		})();
		entry.probe = probe;
		this.#llamaHosts.set(base, entry);
		void probe.finally(() => {
			const now = this.#llamaHosts.get(base);
			if (now !== entry) return;
			if (answered) entry.state = "unknown";
			else this.#llamaHosts.delete(base);
			entry.probe = undefined;
		});
		return probe;
	}

	#shellFor(threadId: string): OrchestrationV2ThreadShell {
		const view = this.#views.get(threadId);
		if (view?.result !== undefined) return view.result.shell;
		return projectThread(this.#meta(threadId, this.#thread(threadId), view), undefined, { rolledBack: view?.rolledBack ?? [] }).shell;
	}

	/**
	 * The folders a client may name as the `cwd` of a file call (`files.ts`): every registered project's root, and every
	 * thread's folder of its own (a Scratch thread's) — the two values T3's client sends, `thread.worktreePath ?? project.workspaceRoot`.
	 */
	workspaceRoots(): string[] {
		const roots = new Set(this.#configured().map((project) => project.path));
		for (const thread of this.#directory) {
			const meta = this.#meta(thread.threadId, this.#thread(thread.threadId), this.#views.get(thread.threadId));
			if (meta.projectPath !== undefined && meta.cwd.startsWith(`${meta.projectPath}/`)) roots.add(meta.cwd);
		}
		return [...roots];
	}

	/** The folder T3 resolves a thread's relative media paths in (`assets.createUrl`, ws.ts): `thread.worktreePath ??
	 * project.workspaceRoot`. `undefined` for a thread whose project is gone; a thread that does not exist is refused, as
	 * any read of it is. */
	async threadFolder(threadId: string): Promise<string | undefined> {
		const { thread } = (await this.projection(threadId)).projection;
		return thread.worktreePath ?? this.#configured().find((project) => project.id === thread.projectId)?.path;
	}

	/** Every live thread the bridge knows, archived ones included (`T3's Wrapped` reads the whole year). */
	threadIds(): string[] {
		return this.#directory.map((thread) => thread.threadId);
	}

	/** The live shell: T3's active threads. An archived thread is not in it (T3's `subscribeShell` snapshot sends
	 * `archivedThreads: []`); the archive lists it (`archivedShellSnapshot`). */
	shellSnapshot(options?: { readonly omitIdleSubagents?: boolean }): OrchestrationV2ShellSnapshot {
		const threads = this.#directory.filter((thread) => thread.archivedAt === undefined).map((thread) => this.#shellFor(thread.threadId));
		for (const shell of threads) this.#shells.set(shell.id as string, shell);
		const snapshot = {
			schemaVersion: 1,
			snapshotSequence: this.nextSequence(),
			projects: this.projects(),
			threads,
			archivedThreads: [],
			eventLogId: this.shellEventLogId,
		} as unknown as OrchestrationV2ShellSnapshot;
		return trimShellSnapshot(snapshot, options?.omitIdleSubagents === true);
	}

	/** The shell stream's current head sequence (the last shell row/event or snapshot read). */
	shellHeadSequence(): number {
		return this.#sequence;
	}

	/**
	 * T3's shell cursor (`planShellResume`): a client at `afterSequence` resumes by replaying the kept shell items
	 * after it, at the head, or from a snapshot when it is stale or names another `eventLogId`.
	 */
	shellResume(afterSequence: number, eventLogId?: string): ShellResumePlan {
		const head = this.#sequence;
		if (!Number.isInteger(afterSequence) || afterSequence < 0 || afterSequence > head) return { kind: "snapshot" };
		if (eventLogId !== undefined && eventLogId !== this.shellEventLogId) return { kind: "snapshot" };
		if (afterSequence === head) return { kind: "head", throughSequence: head };
		if (afterSequence < this.#shellLogFloor) return { kind: "snapshot" };
		const items = this.#shellLog.filter((entry) => entry.item.sequence > afterSequence && entry.item.sequence <= head).map((entry) => entry.item);
		return { kind: "replay", items, throughSequence: head };
	}

	/** T3's `orchestration.getThreadFamily`: the active threads sharing a thread's lineage root. A deleted thread still names its root. */
	async threadFamily(threadId: string): Promise<{ readonly snapshotSequence: number; readonly threads: OrchestrationV2ThreadShell[] }> {
		await this.loaded();
		const record = this.#store.record(threadId) ?? this.#thread(threadId);
		if (record === undefined) return { snapshotSequence: this.#sequence, threads: [] };
		const root = record.lineage.rootThreadId;
		return {
			snapshotSequence: this.#sequence,
			threads: this.#directory.filter((thread) => thread.archivedAt === undefined && thread.lineage.rootThreadId === root).map((thread) => this.#shellFor(thread.threadId)),
		};
	}

	/** T3's `orchestration.getArchivedShellSnapshot`: the archived threads, newest archive first is the client's to sort. */
	archivedShellSnapshot(): { schemaVersion: number; snapshotSequence: number; projects: OrchestrationProjectShell[]; threads: OrchestrationV2ThreadShell[] } {
		return {
			schemaVersion: 1,
			snapshotSequence: this.nextSequence(),
			projects: this.projects(),
			threads: this.#directory.filter((thread) => thread.archivedAt !== undefined).map((thread) => this.#shellFor(thread.threadId)),
		};
	}

	onShell(listener: (item: ShellItem) => void): () => void {
		this.#shellListeners.add(listener);
		return () => this.#shellListeners.delete(listener);
	}

	/** Hear of a person's Stop and of messages sent from outside the thread tools (`OutsideListener`). */
	onOutside(listener: OutsideListener): () => void {
		this.#outsideListeners.add(listener);
		return () => this.#outsideListeners.delete(listener);
	}

	/**
	 * A message someone sends a thread from outside the thread tools: a person's or a client's (`dispatch.ts`), or an
	 * agent's through T3's `t3_thread_send` (`thread-ops.ts`). The listeners hear of it before it is sent (a child's parent
	 * asks to hear back, as T3 makes such a message a new delegated task), and of how the send ended.
	 */
	async sendFromOutside(input: Parameters<Bridge["sendMessage"]>[0]): Promise<void> {
		const after: ((sent: boolean) => Promise<void>)[] = [];
		for (const listener of this.#outsideListeners) {
			// The message goes whatever a listener's bookkeeping does: a person's message is not held up by a report.
			const done = await listener.message?.({ threadId: input.threadId, messageId: input.messageId, text: input.text, provenance: input.provenance ?? USER_WEB, writesMessage: input.continuationOf === undefined && input.note !== true }).catch((error: unknown) => {
				this.#log.warn("a message's follow-up could not be asked for", { threadId: input.threadId, error: messageOf(error) });
				return undefined;
			});
			if (done !== undefined) after.push(done);
		}
		const ended = async (sent: boolean) => {
			for (const each of after) await each(sent).catch((failure: unknown) => this.#log.warn("a message's follow-up could not be settled", { threadId: input.threadId, error: messageOf(failure) }));
		};
		try {
			await this.sendMessage(input);
		} catch (error) {
			await ended(false);
			throw error;
		}
		await ended(true);
	}

	#emitShell(item: ShellItem): void {
		const bytes = Buffer.byteLength(JSON.stringify(item), "utf8");
		this.#shellLog.push({ item, bytes });
		this.#shellLogBytes += bytes;
		while (this.#shellLog.length > SHELL_LOG_MAX_ITEMS || (this.#shellLog.length > 1 && this.#shellLogBytes > SHELL_LOG_MAX_BYTES)) {
			const evicted = this.#shellLog.shift()!;
			this.#shellLogBytes -= evicted.bytes;
			this.#shellLogFloor = Math.max(this.#shellLogFloor, evicted.item.sequence);
		}
		for (const listener of this.#shellListeners) listener(item);
	}

	/** Re-project and re-publish the threads in `only` (all of them without it), and emit the removal of every thread that
	 * is gone. */
	#refreshShells(only?: ReadonlySet<string>): void {
		const seen = new Set<string>();
		for (const threadId of this.#directory.map((thread) => thread.threadId)) {
			seen.add(threadId);
			if (only !== undefined && !only.has(threadId)) continue;
			this.#views.get(threadId)?.recompute();
			this.#publishShell(threadId);
		}
		for (const threadId of [...this.#shells.keys()]) {
			if (seen.has(threadId)) continue;
			this.#shells.delete(threadId);
			this.#forget(threadId, new CommandError(`Thread ${threadId} was removed`));
			this.#emitShell({ kind: "thread.removed", sequence: this.nextSequence(), location: "active", threadId: ThreadId.make(threadId) });
		}
	}

	#publishShell(threadId: string): void {
		if (!this.hasThread(threadId)) return;
		const shell = this.#shellFor(threadId);
		const previous = this.#shells.get(threadId);
		// Archived: it leaves the live shell, as T3's shell stream removes it (`shellStreamItemFromThreadShell`).
		if (shell.archivedAt !== null) {
			if (previous === undefined) return;
			this.#shells.delete(threadId);
			this.#emitShell({ kind: "thread.removed", sequence: this.nextSequence(), location: "active", threadId: ThreadId.make(threadId) });
			return;
		}
		if (previous !== undefined && JSON.stringify(previous) === JSON.stringify(shell)) return;
		this.#shells.set(threadId, shell);
		this.#emitShell({ kind: "thread.updated", sequence: this.nextSequence(), location: "active", thread: shell });
		// A child's change is its parent's card and its background work: an open parent re-projects, any other shows its
		// shell again (re-projecting a released view would read its emptied entries).
		const parent = this.#thread(threadId)?.spawn === undefined ? undefined : this.#thread(threadId)?.lineage.parentThreadId;
		if (parent != null) {
			const view = this.#views.get(parent);
			if (view?.result !== undefined) view.recompute();
			else this.#publishShell(parent);
		}
	}

	/** The cards of the threads this one started: from an open child's live shell, else from the outcome its record keeps,
	 * else from the latest run its summary keeps once that ended (a child whose outcome was not written, say the host
	 * stopped first), and only then working. */
	#children(threadId: string): ChildCard[] {
		const cards: ChildCard[] = [];
		for (const child of this.#directory) {
			const spawn = child.spawn;
			if (spawn === undefined || child.lineage.parentThreadId !== threadId) continue;
			const view = this.#views.get(child.threadId);
			const shell = view?.result?.shell;
			let status: ChildCard["status"];
			let result: string | null = null;
			let completedAt: number | null = null;
			if (shell !== undefined) {
				const active = isActiveShell(shell);
				status = active ? (shell.activityRunStatus === "waiting" ? "waiting" : "running") : shell.status === "idle" ? "pending" : (shell.status as ChildCard["status"]);
				if (!active && shell.latestRunCompletedAt != null) completedAt = DateTime.toEpochMillis(shell.latestRunCompletedAt);
				if (!active && shell.latestVisibleMessage?.role === "assistant") result = shell.latestVisibleMessage.text;
			} else if (spawn.outcome !== undefined) {
				status = spawn.outcome.status;
				result = spawn.outcome.result;
				completedAt = spawn.outcome.completedAt;
			} else if (child.summary?.latestRun != null && ENDED_RUN.has(child.summary.latestRun.status)) {
				const run = child.summary.latestRun;
				status = run.status as ChildCard["status"];
				completedAt = run.completedAt ?? run.requestedAt;
				result = child.summary.latestVisibleMessage?.role === "assistant" ? child.summary.latestVisibleMessage.text : null;
			} else status = "running";
			// A child that waits for reports of its own children works on when they come (T3's `waiting_for_children`):
			// its card is working, with no result yet.
			if (status !== "running" && status !== "waiting" && awaitsChildren(this.#directory, child.threadId)) {
				status = "running";
				result = null;
				completedAt = null;
			}
			cards.push({
				threadId: child.threadId,
				title: child.title,
				prompt: spawn.prompt,
				parentRunId: spawn.parentRunId,
				createdAt: child.createdAt,
				status,
				result,
				completedAt,
				model: shell === undefined ? null : shell.modelSelection.model,
			});
		}
		return cards;
	}

	/** Show `childThreadId`'s card again in its parent: what the card reads besides the child's own shell has changed
	 * (`awaitsChildren`, the requests of the child's children). */
	refreshCard(childThreadId: string): void {
		const parent = this.#thread(childThreadId)?.spawn === undefined ? undefined : this.#thread(childThreadId)?.lineage.parentThreadId;
		if (parent == null || !this.hasThread(parent)) return;
		const view = this.#views.get(parent);
		if (view?.result !== undefined) view.recompute();
		else this.#publishShell(parent);
	}

	/** A child's run settled: keep its outcome on its record, so its parent's card is right after the child's view closes. */
	#recordOutcome(view: ThreadView): void {
		const spawn = this.#thread(view.threadId)?.spawn;
		const projection = view.result?.projection;
		if (spawn === undefined || projection === undefined) return;
		const run = projection.runs.toSorted((left, right) => right.ordinal - left.ordinal)[0];
		if (run === undefined || !["completed", "failed", "interrupted", "cancelled"].includes(run.status)) return;
		const answer = projection.messages.filter((message) => message.runId === run.id && message.role === "assistant" && message.text.trim() !== "").at(-1);
		const outcome: NonNullable<Spawn["outcome"]> = {
			status: run.status as NonNullable<Spawn["outcome"]>["status"],
			result: answer?.text ?? null,
			completedAt: run.completedAt === null ? Date.now() : DateTime.toEpochMillis(run.completedAt),
		};
		if (JSON.stringify(spawn.outcome) === JSON.stringify(outcome)) return;
		void this.#store
			.updateRecord(view.threadId, (record) => {
				if (record.spawn === undefined) return false;
				record.spawn.outcome = outcome;
			})
			.catch((error: unknown) => this.#log.warn("child outcome write failed", { threadId: view.threadId, error: messageOf(error) }));
	}

	// ---- records (for `orchestration.ts`) -----------------------------------------------------------------------

	/** A live thread's record with its summary, from memory. */
	threadRecord(threadId: string): Thread | undefined {
		return this.#thread(threadId);
	}

	/** Every live thread, in creation order. */
	threadRecords(): readonly Thread[] {
		return this.#directory;
	}

	/** Change a live thread's record in one commit (`Threads.updateRecord`). */
	updateThreadRecord(threadId: string, change: (record: ThreadRecord) => boolean | void): Promise<ThreadRecord> {
		return this.#store.updateRecord(threadId, change);
	}

	// ---- threads ----------------------------------------------------------------------------------------------

	/** The view of a thread, opened or not. */
	#viewOf(threadId: string): ThreadView {
		if (!SESSION_ID.test(threadId)) throw new CommandError(`Unknown thread: ${threadId}`);
		let view = this.#views.get(threadId);
		if (view === undefined) {
			view = new ThreadView(threadId, this.#viewHost);
			this.#views.set(threadId, view);
		}
		return view;
	}

	/** A thread that no longer exists: its view ends its subscriptions. */
	#forget(threadId: string, error: Error): void {
		this.#runHolds.get(threadId)?.();
		this.#runHolds.delete(threadId);
		const view = this.#views.get(threadId);
		if (view === undefined) return;
		this.#views.delete(threadId);
		view.forget(error);
	}

	/** What the host holds in memory, in numbers: the process's own, and the largest open threads. No content. */
	memory(): Record<string, unknown> {
		return memoryReport([...this.#views.values()].map((view) => view.memory()), this.#store.searchChars());
	}

	/** Keep a thread open while `hold` runs or a subscriber exists. A thread the host does not know is refused here, for
	 * every write path: its view would only wait for a head that never comes. Until the thread list has loaded, a write
	 * waits for it instead (a client that reconnects to a host still starting). */
	acquire(threadId: string): () => void {
		if (this.#directoryBooted && !this.hasThread(threadId)) throw new CommandError(`Unknown thread: ${threadId}`);
		return this.#viewOf(threadId).hold();
	}

	/** After each projection of an open thread: the shell, and the sidebar summary on a load, at a run's end, or when the
	 * latest run changed otherwise (an undo); and a hold while the thread runs. */
	#projected(view: ThreadView, change: { readonly loaded: boolean; readonly settled: boolean }): void {
		// A load writes the first snapshot; a run boundary writes the assistant reply without a per-token document write.
		const run = this.#keptRun(view);
		const kept = this.#thread(view.threadId)?.summary?.latestRun;
		const runChanged = run !== undefined && JSON.stringify(run) !== JSON.stringify(kept ?? null);
		if (change.loaded || change.settled || runChanged) this.#remember(view, run);
		if (change.settled) this.#recordOutcome(view);
		if (change.settled) this.#idle.arm(view.threadId);
		// The first sight of a run as the thread's latest that ended: the summary still keeps the one before it.
		if (run != null && run.id !== kept?.id) this.#passOver(view, kept ?? null, run);
		this.#stops.settle(view);
		this.#holdWhileRunning(view);
		this.#limits.reached(view);
		this.#publishShell(view.threadId);
	}

	/**
	 * A run that ended silent (`endsSilent`) leaves its thread as read as it was: the read watermark moves over the run,
	 * unless the run before it is still unread (T3's `hasUnseenCompletion`). T3's other unannounced run, a stopped one, is
	 * never unread either. Done once, as the run ends: a later "Mark unread" stands. A completed run that carries T3's
	 * stop flag is a silent one (a Stop leaves its run interrupted, and its row goes with the run's end).
	 */
	#passOver(view: ThreadView, before: SummaryRun | null, run: SummaryRun): void {
		const shell = view.result?.shell;
		const visited = this.#thread(view.threadId)?.lastVisitedAt;
		if (shell?.status !== "completed" || shell.latestRunStopRequested !== true || run.completedAt === null || visited === undefined) return;
		if (before !== null && before.completedAt !== null && before.status !== "interrupted" && before.status !== "cancelled" && before.completedAt > visited) return;
		void this.sidebar
			.visit(view.threadId, new Date(run.completedAt).toISOString(), false, undefined)
			.catch((error: unknown) => this.#log.warn("a silent run's read watermark was not moved", { threadId: view.threadId, error: messageOf(error) }));
	}

	/** The latest run as the summary keeps it, from an open thread's shell: `null` with no run, `undefined` while one runs
	 * (the summary keeps the last settled run; a running thread is open, so its shell is the live one). */
	#keptRun(view: ThreadView): SummaryRun | null | undefined {
		const shell = view.result?.shell;
		if (shell === undefined || shell.status === "running") return undefined;
		if (shell.latestRunId === null) return null;
		const ms = (value: DateTime.Utc | null | undefined): number | null => (value == null ? null : DateTime.toEpochMillis(value));
		return {
			id: String(shell.latestRunId),
			status: shell.status,
			requestedAt: ms(shell.latestRunRequestedAt) ?? DateTime.toEpochMillis(shell.createdAt),
			startedAt: ms(shell.latestRunStartedAt),
			completedAt: ms(shell.latestRunCompletedAt),
			...(shell.lastErrorClass == null ? {} : { errorClass: shell.lastErrorClass }),
			...(shell.usageLimitResetAt == null ? {} : { resetAt: shell.usageLimitResetAt }),
		};
	}

	/** Keep a running thread open until its run ends; the run's end lets it close after the usual idle time. */
	#holdWhileRunning(view: ThreadView): void {
		const running = view.result?.shell.status === "running";
		const hold = this.#runHolds.get(view.threadId);
		if (running && hold === undefined && !this.#closed) this.#runHolds.set(view.threadId, view.hold());
		else if (!running && hold !== undefined) {
			this.#runHolds.delete(view.threadId);
			hold();
		}
	}

	/** Watch every task of the Harness: a thread's head conversation that gains live work (a prompt from anywhere — a
	 * client, an agent, a scheduled task — or a run resumed after a restart) is opened, and its projection holds it while
	 * it runs. Only a new task opens anything (a conversation's lasting background task does not hide a later run); a
	 * projection that shows no run lets it close again. */
	async #watchRuns(): Promise<void> {
		try {
			const watch = await this.#store.harness.watchTaskGraph(BACKGROUND_CONTEXT);
			if (this.#closed) {
				await watch.stop();
				return;
			}
			this.#taskWatch = watch;
			this.#onTaskGraph(watch.value);
			watch.start(async (call) => {
				if (call.kind === "value") this.#onTaskGraph(call.value);
			});
		} catch (error) {
			this.#log.warn("the task graph watch failed: runs that start without a client are not followed", { error: messageOf(error) });
		}
	}

	#onTaskGraph(graph: TaskGraph): void {
		if (this.#closed) return;
		this.approvals.graph(graph);
		const arrived = new Set<number>();
		for (const [taskId, task] of Object.entries(graph.tasks)) if (!this.#liveTasks.has(taskId)) arrived.add(Number(task.conversationId));
		this.#liveTasks = new Set(Object.keys(graph.tasks));
		if (arrived.size === 0) return;
		const heads = new Map(this.#directory.map((thread) => [thread.head, thread.threadId]));
		for (const conversationId of arrived) {
			const threadId = heads.get(conversationId);
			if (threadId === undefined || this.#runHolds.has(threadId)) continue;
			// Open it for a projection; while that shows a run, `#holdWhileRunning` keeps it open.
			this.acquire(threadId)();
		}
	}

	#remember(view: ThreadView, run: SummaryRun | null | undefined): void {
		const shell = view.result?.shell;
		if (shell === undefined) return;
		const latest = shell.latestVisibleMessage;
		void this.#store
			.remember(view.threadId, {
				updatedAt: DateTime.toEpochMillis(shell.updatedAt),
				latestVisibleMessage: latest === null ? null : { id: latest.id, role: latest.role, text: latest.text, updatedAt: DateTime.toEpochMillis(latest.updatedAt) },
				latestUserMessageAt: shell.latestUserMessageAt === null ? null : DateTime.toEpochMillis(shell.latestUserMessageAt),
				latestUserAuthoredMessageAt: shell.latestUserAuthoredMessageAt == null ? null : DateTime.toEpochMillis(shell.latestUserAuthoredMessageAt),
				...(run === undefined ? {} : { latestRun: run }),
				itemCount: shell.itemCount,
				visibleItemCount: shell.visibleItemCount,
			})
			.catch((error: unknown) => this.#log.warn("sidebar summary write failed", { threadId: view.threadId, error: messageOf(error) }));
	}

	/** The stream's state as subscribers were last brought to it, without a flush (a slow subscriber's catch-up). */
	currentStream(threadId: string): { readonly sequence: number; readonly projection: OrchestrationV2ThreadProjection } | undefined {
		return this.#views.get(threadId)?.stream;
	}

	/** The stream's current state for a reader that is not a subscriber (T3's HTTP snapshot routes): pending changes are
	 * flushed first, so a subscription that resumes after the answered sequence misses nothing. */
	async streamSnapshot(threadId: string): Promise<{ readonly sequence: number; readonly projection: OrchestrationV2ThreadProjection }> {
		await this.projection(threadId);
		const release = this.acquire(threadId);
		try {
			return this.#viewOf(threadId).flush()!;
		} finally {
			release();
		}
	}

	/** Wait until the thread's transcript is loaded and return its projection. A thread absent from the threads
	 * document is the typed not-found — never a fabricated empty thread (design.md, Invariants). */
	async projection(threadId: string, timeoutMs = 30_000): Promise<ProjectionResult> {
		if (!this.hasThread(threadId)) throw new CommandError(`Unknown thread: ${threadId}`);
		const release = this.acquire(threadId);
		try {
			return await this.#viewOf(threadId).projection(timeoutMs);
		} finally {
			release();
		}
	}

	/**
	 * T3's `orchestration.getTurnItem`: one item of a thread's projection as it is stored. The shell and stream send a
	 * *wire* item, whose tool output is withheld (`outputOmitted`, as T3's `projectTurnItemForWire` withholds it); a row
	 * the user expands asks here for the full one. `null`: the thread has no such item.
	 */
	async turnItem(threadId: string, itemId: string): Promise<OrchestrationV2TurnItem | null> {
		const { projection } = await this.projection(threadId);
		const items = [...projection.turnItems, ...projection.visibleTurnItems.map((row) => row.item)];
		return (items.find((item) => String(item.id) === itemId) as OrchestrationV2TurnItem | undefined) ?? null;
	}

	/** T3's `tool-output-image` asset: the `index`th image a tool row shows (its output's image markers, in order), as
	 * the model was given it. `null`: the thread has no such row or image. */
	async toolOutputImage(threadId: string, itemId: string, index: number): Promise<{ readonly data: string; readonly mimeType: string } | null> {
		if (!this.hasThread(threadId)) return null;
		const { toolImages } = await this.projection(threadId);
		const image = toolImages.get(itemId)?.[index];
		if (image === undefined) return null;
		if (image.data !== undefined) return { data: image.data, mimeType: image.mimeType };
		if (image.at === undefined) return null;
		const release = this.acquire(threadId);
		try {
			const data = await this.#viewOf(threadId).imageData(image.at);
			return data === undefined ? null : { data, mimeType: image.mimeType };
		} finally {
			release();
		}
	}

	/**
	 * Every conversation on this host, as the usage view reads it: the head view of each thread in the directory, with
	 * its whole transcript and the conversation id that names them. Used by `server.getUsageSummary` (see `usage.ts`). A thread
	 * the host cannot open is skipped rather than guessed at; a thread with no usage contributes no records.
	 */
	async usageConversations(timeoutMs = 30_000): Promise<{ readonly conversationId: number; readonly entries: readonly EntryRecord[] }[]> {
		const threadIds = this.#directory.map((thread) => thread.threadId);
		const loaded = await Promise.all(
			threadIds.map(async (threadId) => {
				try {
					await this.projection(threadId, timeoutMs);
				} catch {
					return undefined;
				}
				const view = this.#views.get(threadId);
				// The whole transcript: the view's entries are the active context only, after the last compaction's cut.
				const entries = view?.transcript;
				const conversationId = view?.conversationId;
				if (entries === undefined || conversationId === undefined) return undefined;
				return { conversationId, entries };
			}),
		);
		return loaded.filter((entry): entry is { conversationId: number; entries: readonly EntryRecord[] } => entry !== undefined);
	}

	/** The thread a conversation is shown as: the live thread whose head it is. */
	threadIdForConversation(conversationId: number): Promise<string | undefined> {
		return this.#store.threadIdForConversation(conversationId);
	}

	/** A model's call in `threadId`'s current round that has not ended, by its id: the card a call is (`ask_user`,
	 * `request_secret`) is answered with a signal to its task. */
	async liveCall(threadId: string, callId: string): Promise<LiveCall | undefined> {
		const head = this.threadOrigin(threadId) === undefined ? undefined : (this.#thread(threadId)?.head as ConversationId | undefined);
		if (head === undefined) return undefined;
		const harness = this.#store.harness;
		const slot = (await harness.snapshot(LiveDoc, head, BACKGROUND_CONTEXT))?.tools?.find((each) => each.callId === callId);
		if (slot?.taskId === undefined || slot.status === "done") return undefined;
		const input = (await harness.getTask(slot.taskId, BACKGROUND_CONTEXT))?.input as ToolTaskInput | undefined;
		const conversation = await harness.conversation(head, BACKGROUND_CONTEXT);
		if (input?.kind !== "model" || conversation === undefined) return undefined;
		const entry = (await conversation.entries({ minEntryId: input.assistant, maxEntryId: input.assistant }, 1, undefined, BACKGROUND_CONTEXT)).items[0];
		const call = (entry?.model ?? []).flatMap((message) => (message.role === "assistant" ? message.content : [])).find((block) => block.type === "toolCall" && block.id === callId);
		return call?.type === "toolCall" ? { name: call.name, taskId: slot.taskId, arguments: call.arguments } : undefined;
	}

	/** Up to `count` entries of `threadId`'s log (`logEntry`), in `query`'s order within its ids. Read through the live
	 * head (pi-durable's fork-aware history), so an entry an undo took back is not there. */
	async threadLog(threadId: string, query: { readonly minEntryId?: number; readonly maxEntryId?: number; readonly order: "ascending" | "descending" }, count: number): Promise<(LogEntry & { readonly entry: number })[]> {
		const head = this.#thread(threadId)?.head;
		const conversation = head === undefined ? undefined : await this.#store.harness.conversation(head as ConversationId, BACKGROUND_CONTEXT);
		const found: (LogEntry & { readonly entry: number })[] = [];
		if (conversation === undefined || count <= 0) return found;
		let cursor: Parameters<typeof conversation.entries>[2];
		do {
			const page = await conversation.entries(query as Parameters<typeof conversation.entries>[0], 50, cursor, BACKGROUND_CONTEXT);
			for (const record of page.items as unknown as readonly EntryRecord[]) {
				const shown = logEntry(record);
				if (shown !== undefined) found.push({ entry: record.id, ...shown });
				if (found.length === count) return found;
			}
			cursor = page.next;
		} while (cursor !== undefined);
		return found;
	}

	/** A thread's shell: its sidebar row, current whether or not the thread is open. */
	threadShell(threadId: string): OrchestrationV2ThreadShell {
		return this.#shellFor(threadId);
	}

	/**
	 * Wait until `read` answers from the thread's projection, holding the thread open meanwhile; `undefined` when the time
	 * is up first. Every new view of the thread wakes it; nothing polls.
	 */
	async waitFor<T>(threadId: string, read: (projection: OrchestrationV2ThreadProjection) => T | undefined, timeoutMs: number, signal?: AbortSignal): Promise<T | undefined> {
		if (!this.hasThread(threadId)) throw new CommandError(`Unknown thread: ${threadId}`);
		const release = this.acquire(threadId);
		const timedOut = new Error("timed out");
		try {
			const view = this.#viewOf(threadId);
			return await view.waitFor(
				() => {
					const projection = view.loaded ? view.result?.projection : undefined;
					return projection === undefined ? undefined : read(projection);
				},
				timeoutMs,
				() => timedOut,
				signal,
			);
		} catch (error) {
			if (error === timedOut) return undefined;
			throw error;
		} finally {
			release();
		}
	}

	/** Subscribe to a thread's stream (`ThreadView.subscribe`). A thread the host does not know refuses synchronously (the
	 * stream carries the typed not-found); it never sends an empty projection. */
	subscribeThread(threadId: string, afterSequence: number | undefined, update: (update: StreamUpdate) => void, onEnd: () => void = () => {}): () => void {
		if (!this.hasThread(threadId)) throw new CommandError(`Unknown thread: ${threadId}`);
		return this.#viewOf(threadId).subscribe(afterSequence, update, onEnd);
	}

	// ---- commands ---------------------------------------------------------------------------------------------

	/**
	 * Run a command once per `commandId` (T3's command receipts): a retry after it was accepted — a lost ack, a
	 * reconnect, a restart — gets the answer kept for it, and a duplicate that arrives while it runs joins it. A refused
	 * command keeps no receipt, so its retry runs again.
	 */
	receipted(commandId: string, run: () => Promise<number>): Promise<number> {
		const running = this.#commandResults.get(commandId);
		if (running !== undefined) return running;
		const result = (async () => {
			const kept = await this.#store.receipt(commandId);
			if (kept !== undefined) return kept;
			const sequence = await run();
			await this.#store.recordReceipt(commandId, sequence);
			return sequence;
		})().finally(() => this.#commandResults.delete(commandId));
		this.#commandResults.set(commandId, result);
		return result;
	}

	/** Configure the thread's head (a model or thinking-level choice), then re-read its configuration. */
	async #configureHead(state: ThreadView, change: AgentChange): Promise<void> {
		const head = await state.head();
		const conversation = await this.#store.harness.conversation(head as ConversationId, BACKGROUND_CONTEXT);
		if (conversation === undefined) throw new CommandError(`No head for thread ${state.threadId}`);
		await conversation.configure(change, BACKGROUND_CONTEXT);
		const agent = await conversation.agent(BACKGROUND_CONTEXT);
		state.configured({
			model: agent.model === undefined ? null : { provider: agent.model.provider, modelId: agent.model.modelId },
			thinkingLevel: agent.thinkingLevel,
		});
	}

	/**
	 * A new thread. `launchText` is the launch's first message (or title): T3's server gives a thread launched in the
	 * Scratch project a folder of its own, claimed at launch — a thread whose row already exists is a replayed create and
	 * claims nothing, exactly T3's "only the first attempt claims one" (ManagedProjectFolders, ThreadLaunchService).
	 */
	async createThread(options: {
		threadId?: string | undefined;
		projectId: string;
		launchText?: string;
		title?: string;
		provenance?: Provenance;
		/** A child thread: its parent link, the node of its card and how it was started. */
		child?: { readonly lineage: ThreadLineage; readonly nodeId: string; readonly spawn: Spawn };
	}): Promise<string> {
		const project = this.config.registry.list().find((p) => p.id === options.projectId);
		if (project === undefined) throw new CommandError(`Unknown project: ${options.projectId}`);
		const id = options.threadId !== undefined && SESSION_ID.test(options.threadId) ? options.threadId : randomUUID();
		if (this.#thread(id) !== undefined) return id;
		const scratchRoot = this.config.scratchDir;
		let cwd: string | undefined;
		if (options.launchText !== undefined && scratchRoot !== undefined && isScratchRoot(project.cwd, scratchRoot)) {
			cwd = await claimScratchThreadFolder(scratchRoot, id, options.launchText, this.config.env, this.config.context ?? BACKGROUND_CONTEXT);
		}
		await this.#store.create({
			threadId: id,
			projectId: project.id,
			provenance: options.provenance ?? USER_WEB,
			...(cwd === undefined ? {} : { cwd }),
			...(options.title === undefined ? {} : { title: options.title }),
			...(options.child === undefined ? {} : { lineage: options.child.lineage, forkedFrom: { type: "node" as const, nodeId: options.child.nodeId }, spawn: options.child.spawn }),
		});
		return id;
	}

	/**
	 * T3's `orchestration.launchThread` (and a scheduled task's launch): create the thread, apply the client's model, then
	 * start the first message under the launch's commandId, so a retried launch sends it once.
	 */
	async launchThread(input: {
		commandId: string;
		threadId?: string | undefined;
		projectId: string;
		title?: string | undefined;
		/** T3's `generateTitle`: the launch's title is the first message's `titleSeed`. */
		generateTitle?: boolean | undefined;
		modelSelection: { model?: string; options?: readonly { id: string; value: string | boolean }[] } | undefined;
		workspaceStrategy?: { type?: string } | undefined;
		initialMessage?: { messageId?: string; text: string; context?: OrchestrationMessageContext | undefined; attachments?: readonly AttachmentRecord[] | undefined } | undefined;
		/** Who launched it: the thread and its first message carry it (T3's `ThreadLaunchService`). */
		provenance?: Provenance;
		/** The paired client that launched it, when a person did in T3. */
		client?: HostCommandClient;
		/** Who launched it, when no person did (an automation, a task). */
		origin?: MessageOrigin;
		/** T3 0.1.14: launch into the existing empty thread `threadId` instead of making one. */
		reuseExistingThread?: boolean | undefined;
	}): Promise<string> {
		// A Scratch launch names the folder it claims: T3 names it from the first message, else the title.
		const launchText = input.initialMessage?.text ?? input.title;
		const provenance = input.provenance ?? USER_WEB;
		const reuse = input.reuseExistingThread === true;
		if (reuse && input.threadId === undefined) throw new ThreadLaunchRefusedError("Reusing an existing thread requires a thread id.");
		// T3 0.1.14 (`threadIdTaken`): a launch onto the id of a thread that another command made, a deleted one included
		// (T3's tombstones keep their ids), creates nothing; T3's web app gives the draft a new thread id, and the person
		// sends it again. A replay of the launch that made it finds the receipt that launch kept and goes on. An empty
		// active thread of the launch's project is taken over, as T3 takes one over for `reuseExistingThread`
		// (`validateReusableThread`), and unlike T3 without it too when a person's launch made it: here a launch makes its
		// thread before its first message, which can then be refused, and the person's next send (T3 keeps the draft's id
		// after such a refusal) goes there.
		const replay = (await this.#store.receipt(input.commandId)) !== undefined;
		// T3 checks a launch's selection before it creates the thread (`assertProviderInstanceEnabled`), so a launch refused
		// for it leaves no empty thread behind. A replayed launch, whose thread exists, is not checked again: T3 skips the
		// check for a command it already accepted.
		if (!replay || input.threadId === undefined || !this.hasThread(input.threadId)) this.checkSelection(input.modelSelection);
		// T3 runs one command at a time, and its claim of an empty thread (`expectedEmpty`) refuses a second launch into it.
		// Here a launch that names its thread id holds that id until its first message is placed, and a second one is
		// refused at once; whether the thread is empty is read while holding it, before anything is written.
		// The same launch sent again while it runs (a client's resend after a lost connection) has no receipt yet: it joins the
		// first and gets its answer, as a duplicate command in flight joins the first (`receipted`).
		const claimed = !replay && input.threadId !== undefined ? input.threadId : undefined;
		const launched = Promise.withResolvers<string>();
		if (claimed !== undefined) {
			const holder = this.#launching.get(claimed);
			if (holder?.commandId === input.commandId) return holder.done;
			if (holder !== undefined) throw reuse ? new ThreadLaunchRefusedError(`Thread ${claimed} is no longer empty.`) : new ThreadIdTakenError();
			// A launch that fails rejects its joiners too; nothing else awaits it.
			launched.promise.catch(() => {});
			this.#launching.set(claimed, { commandId: input.commandId, done: launched.promise });
		}
		try {
			if (claimed !== undefined) {
				const existing = this.#thread(claimed);
				if (existing === undefined && reuse) throw new ThreadLaunchRefusedError();
				if (existing !== undefined) {
					const takenOver = reuse || (existing.createdBy === "user" && existing.lineage.parentThreadId === null && existing.forkedFrom === null && existing.pendingContext === undefined);
					const empty = takenOver && existing.projectId === input.projectId && existing.archivedAt === undefined && (await this.projection(claimed).then(({ projection }) => projection.messages.length === 0 && projection.runs.length === 0));
					if (!empty) throw reuse ? new ThreadLaunchRefusedError(NOT_REUSABLE) : new ThreadIdTakenError();
				}
			}
			const threadId = await this.createThread({
				threadId: input.threadId,
				projectId: input.projectId,
				provenance,
				// T3's launch creates the thread with the launch's title.
				...(input.title === undefined || input.title.trim() === "" ? {} : { title: input.title.trim() }),
				// T3's launch: Scratch has no Git, so a new-worktree request there is the root, with a folder of its own.
				...(launchText !== undefined && [undefined, "root", "worktree"].includes(input.workspaceStrategy?.type) ? { launchText } : {}),
			}).catch((error: unknown) => {
				// The store refuses a deleted thread's id by name.
				throw !replay && input.threadId !== undefined && error instanceof HostError && error.code === "unknown_thread" ? new ThreadIdTakenError() : error;
			});
			// T3 keeps a launch's receipt with the thread it creates, so a launch that made its thread and then failed is
			// replayed when retried. The receipt is all that tells that retry from a collision, so a launch that names no thread
			// id keeps none; it answers no sequence.
			if (!replay && input.threadId !== undefined) await this.#store.recordReceipt(input.commandId, 0);
			await this.applySelection(threadId, input.modelSelection);
			const message = input.initialMessage;
			if (message !== undefined && message.text.trim().length > 0) {
				// The launch's commandId is the message's request id: pi-durable sends a retried launch's message once.
				await this.sendMessage({
					threadId,
					commandId: input.commandId,
					messageId: message.messageId ?? `launch-${input.commandId}`,
					text: message.text,
					mode: "start",
					provenance,
					...(input.client === undefined ? {} : { client: input.client }),
					...(input.origin === undefined ? {} : { origin: input.origin }),
					...(input.generateTitle === true && input.title !== undefined && input.title.trim() !== "" ? { titleSeed: input.title.trim() } : {}),
					...(message.attachments === undefined ? {} : { attachments: message.attachments }),
					...(message.context === undefined ? {} : { context: message.context }),
				});
			}
			launched.resolve(threadId);
			return threadId;
		} catch (error) {
			launched.reject(error);
			throw error;
		} finally {
			if (claimed !== undefined) this.#launching.delete(claimed);
		}
	}

	/**
	 * T3's selection, applied: the model it names and the `thinking` level it carries. The client owns the choice, the
	 * catalog owns availability (an unknown model is refused by name); no `thinking` option leaves the level alone,
	 * because the bridge computes no defaults (design.md, north star).
	 */
	async applySelection(threadId: string, selection: { model?: string; options?: readonly { id: string; value: string | boolean }[] } | undefined): Promise<void> {
		// The priority is kept last, so a refused selection keeps none of it; its value is checked first.
		const priority = this.#priorityChoice(selection?.options);
		await this.#applyModel(threadId, selection);
		if (priority !== undefined) await this.#applyPriority(threadId, priority);
	}

	/** `applySelection`'s refusals, made before there is a thread to apply the selection to: a launch, a create or a child
	 * refused for its selection then leaves no thread behind. */
	checkSelection(selection: { model?: string; options?: readonly { id: string; value: string | boolean }[] } | undefined): void {
		this.#priorityChoice(selection?.options);
		const missing = this.missingModel(selection);
		if (missing !== undefined) throw new CommandError(`Not in the catalog: ${missing}`);
		// As `#applyModel`: a level is checked only beside a model.
		const thinking = selection?.model !== undefined && splitSlug(selection.model) !== undefined ? thinkingOf(selection.options) : undefined;
		if (thinking !== undefined && !THINKING_LEVELS.includes(thinking)) throw new CommandError(`Unknown thinking level: ${thinking}`);
	}

	/**
	 * The model a selection names, as `provider/model`, when the catalog does not have it: a selection naming it is
	 * refused ("Not in the catalog: …"). A selection that names no `provider/model` applies no model, so none is missing.
	 */
	missingModel(selection: { model?: string } | undefined): string | undefined {
		const model = selection?.model === undefined ? undefined : splitSlug(selection.model);
		if (model === undefined || this.#viewHost.catalog().some((entry) => entry.provider === model.provider && entry.modelId === model.modelId)) return undefined;
		return `${model.provider}/${model.modelId}`;
	}

	/** Whether the catalog lists any model of the provider a `provider/model` slug names. One that lists none may only
	 * not have loaded: pi goes on without a models file that does not parse. */
	providerListed(model: string): boolean {
		const ref = splitSlug(model);
		return ref !== undefined && this.#viewHost.catalog().some((entry) => entry.provider === ref.provider);
	}

	/** A selection's model and thinking level, applied to the thread's head. */
	async #applyModel(threadId: string, selection: { model?: string; options?: readonly { id: string; value: string | boolean }[] } | undefined): Promise<void> {
		const model = selection?.model === undefined ? undefined : splitSlug(selection.model);
		if (model === undefined) return;
		const thinking = thinkingOf(selection?.options);
		const release = this.acquire(threadId);
		try {
			const current = this.#viewOf(threadId).configuration;
			const modelChanged = current?.model?.provider !== model.provider || current?.model?.modelId !== model.modelId;
			const thinkingChanged = thinking !== undefined && current?.thinkingLevel !== thinking;
			if (!modelChanged && !thinkingChanged) return;
			// The model first: an unknown one is refused, and the level is applied to the thread the model landed on.
			const state = this.#viewOf(threadId);
			if (modelChanged) {
				if (!state.catalog.some((entry) => entry.provider === model.provider && entry.modelId === model.modelId)) {
					throw new CommandError(`Not in the catalog: ${model.provider}/${model.modelId}`);
				}
				await this.#configureHead(state, { model: { provider: model.provider, modelId: model.modelId } });
			}
			if (thinkingChanged) {
				if (!THINKING_LEVELS.includes(thinking)) throw new CommandError(`Unknown thinking level: ${thinking}`);
				await this.#configureHead(state, { thinkingLevel: thinking as ModelThinkingLevel });
			}
		} finally {
			release();
		}
	}

	/** The prompt's attachment blocks: where each attachment is saved ("Attachments:" and a path per line, hidden in T3's
	 * display), then the images inline when the head's model takes them. */
	#attachmentBlocks(state: ThreadView, kept: readonly KeptAttachment[]): ContentBlock[] | undefined {
		if (kept.length === 0) return undefined;
		const model = state.configuration?.model ?? state.view?.docs["pi.agent"]?.model ?? null;
		const bytes = new Map(kept.flatMap((attachment) => (attachment.bytes === undefined ? [] : [[attachment.record.id, attachment.bytes] as const])));
		const images = selectImageBlocks(state.catalog, model, kept.map((attachment) => attachment.record), (id) => {
			const found = bytes.get(id);
			return found === undefined ? null : { data: Buffer.from(found).toString("base64"), mimeType: "" };
		});
		const list = ["Attachments:", ...kept.map(({ path }) => `- ${path}`)].join("\n");
		return [{ type: "text" as const, text: list, hidden: true }, ...(images ?? [])];
	}

	/** A message's attachments, kept in the environment (`Attachments.keep`); a host without an attachment dir takes none. */
	async #keepAttachments(threadId: string, messageId: string, records: readonly AttachmentRecord[] | undefined): Promise<KeptAttachment[]> {
		if (records === undefined || records.length === 0) return [];
		if (this.#attachments === undefined) throw new CommandError("This host takes no attachments.");
		try {
			return await this.#attachments.keep(threadId, messageId, records);
		} catch (error) {
			throw new CommandError((error as Error).message);
		}
	}

	/**
	 * The queue's commands, before a message is taken (`queued-commands.ts`). Commands left at the front of a queue
	 * that no run works on are answered first: the message is about to make pi-durable place what is queued, and
	 * placed, a `/compact` would be a prompt. And a `/compact` or `/reload` sent as a queued message waits its turn
	 * behind the run that works; `true` when this message is one and was queued. With no run to wait behind, or sent
	 * any other way, it is answered now, as any command is.
	 */
	async #queuesCommand(input: { readonly threadId: string; readonly commandId: string; readonly messageId: string; readonly text: string; readonly mode: string }, state: ThreadView, head: number): Promise<boolean> {
		const inbox = state.view?.docs["pi.inbox"] as { items?: readonly unknown[] } | undefined;
		if (state.view?.docs["pi.live"]?.run === undefined && (inbox?.items?.length ?? 0) > 0) await this.#store.queue.answerLeading(input.threadId);
		if (input.mode !== "queue" || !this.queuedCommands.active || queuedCommand(input.text) === undefined) return false;
		return this.#store.queueBehindRun({ threadId: input.threadId, conversationId: head, requestId: input.commandId, message: input.text.trim(), messageId: input.messageId });
	}

	/** `text` as the integrator has the host post it into a thread on an agent's behalf (`BridgeConfig.postedText`). */
	postedText(text: string): string {
		return this.config.postedText?.(text) ?? text;
	}

	/** The non-person origin of a message the caller did not name explicitly: another thread, or a scheduled task. */
	#messageOrigin(provenance: Provenance, scheduledTaskId: string | undefined): MessageOrigin | undefined {
		if (provenance.senderThreadId !== undefined) {
			const title = this.#thread(provenance.senderThreadId)?.title?.trim();
			return {
				kind: "agent",
				key: `thread:${provenance.senderThreadId}`,
				id: provenance.senderThreadId,
				...(title === undefined || title === "" ? {} : { name: title }),
			};
		}
		if (scheduledTaskId !== undefined) return { kind: "task", key: `task:${scheduledTaskId}`, id: scheduledTaskId };
		return undefined;
	}

	async sendMessage(input: {
		threadId: string;
		commandId: string;
		messageId: string;
		text: string;
		mode: "start" | "queue" | "steer" | "restart";
		context?: OrchestrationMessageContext | undefined;
		attachments?: readonly AttachmentRecord[] | undefined;
		/** T3's `titleSeed`: honoured only on a thread with no messages yet (Orchestrator's message count 0). */
		titleSeed?: string | undefined;
		/** Who sent it (absent: a person in the web app). */
		provenance?: Provenance;
		/** The paired client that sent it, when a person typed it in T3. */
		client?: HostCommandClient;
		/** Who sent it, when no person did (another thread's agent, an MCP agent, an automation, a task). */
		origin?: MessageOrigin;
		/** Add it without starting a turn (`mode: "notify"`): the next turn sees it. */
		note?: boolean;
		/** Sent by the host on its own (a child's report), not by someone: it does not end a snooze (T3's automatic wake). */
		automatic?: boolean;
		/** T3's Resume (`manualContinuationOfRunId`): the run it continues. The run goes on with no new message, as after
		 * `/continue`; the text T3 sends with it ("Continue where you left off.") is not written and not shown. */
		continuationOf?: string;
	}): Promise<void> {
		// What the host posts on an agent's behalf quotes other threads: the integrator's rewrite of it (`postedText`).
		if (input.automatic === true) input = { ...input, text: this.postedText(input.text) };
		const release = this.acquire(input.threadId);
		try {
			const state = this.#viewOf(input.threadId);
			const head = await state.head();
			// T3 0.1.12 (`resolveMessageDispatch`): a slash command sent as a steer while a run works is queued behind it
			// instead, as a provider would run a steered command in place of the turn's task.
			if (input.mode === "steer" && state.view?.docs["pi.live"]?.run !== undefined && isSlashCommand({ text: input.text, attachments: input.attachments ?? [] })) input = { ...input, mode: "queue" };
			// T3's Orchestrator wakes a settled thread on new activity; the explicit override is cleared before the run. A
			// message someone sent also ends a snooze; an automatic one (a note, a child's report, since 0.1.13 a scheduled
			// task's prompt) does not.
			const record = this.#thread(input.threadId);
			const snooze = input.automatic !== true && input.note !== true && !SCHEDULED_MESSAGE_ID.test(input.messageId) && record?.snoozedUntil !== undefined;
			if (record?.settledOverride !== undefined || snooze) {
				await this.#store.wake(input.threadId, snooze);
				this.#republish(input.threadId);
			}
			if (input.continuationOf !== undefined) {
				await this.#commands.continue(input.threadId, input.commandId, head, { resumed: { state, runId: input.continuationOf } });
				return;
			}
			if (await this.#queuesCommand(input, state, head)) return;
			// A slash command this host answers itself (`/compact`, `/reload`, `/context`, `/undo`, `/redo`, `/tree`, `/continue`).
			// Did a person type it? The integrator's commands are answered for no one else (`ThreadCommands.run`). Who
			// made it says most: an agent's and an outside client's messages are an agent's. A scheduled task's prompt
			// carries the provenance of whoever made the task, so a person's task is told by its message's id. A sending
			// thread and the host's own messages are an agent's today as well; they are named so that it stays so.
			const typed = (input.provenance ?? USER_WEB).createdBy === "user" && input.provenance?.senderThreadId === undefined && input.automatic !== true && !SCHEDULED_MESSAGE_ID.test(input.messageId);
			if (await this.#commands.run(input.threadId, input.messageId, input.text.trim(), state, head, typed, input.client)) return;
			const busy = state.view?.docs["pi.live"]?.run !== undefined;
			// T3's Orchestrator: the first message's `titleSeed` sets the title and starts an "initial" generation on it.
			const seed = input.titleSeed?.trim();
			// A side chat's own rows start empty (its inherited history is not shown), so its first message seeds its title, as
			// T3's side chat has no messages before it. Since 0.1.11 a title chosen before the first message is kept.
			const seeded =
				seed !== undefined &&
				seed !== "" &&
				(!this.#hasMessages(state) || record?.pendingContext?.type === "side_chat") &&
				(record === undefined || !titleSetBeforeFirstMessage(record, seed));
			const previousTitle = this.#thread(input.threadId)?.title ?? "";
			if (seeded) {
				this.#titles.cancel(input.threadId);
				await this.#titles.store(input.threadId, seed);
				this.#titles.begin(input.threadId, input.commandId, "first-message");
			}
			// The client's message id rides in the entry (`app.user`, placed by `Threads.submit`); `requestId` stays the
			// commandId for durable dedup (design.md, Invariants). Attachments are kept in the environment before the message
			// names them (an upload is copied there under a deterministic id), then named to the model by path; images also go
			// inline when the model takes them. The records ride in the entry's data, for display.
			const kept = await this.#keepAttachments(input.threadId, input.messageId, input.attachments);
			const attachments = input.attachments === undefined ? undefined : kept.map((attachment) => attachment.record);
			const context = rebindContext(input.context, input.attachments, attachments);
			const attachmentBlocks = this.#attachmentBlocks(state, kept);
			// A side chat's note or a fork brought back (T3's pending context transfer) goes with any message that is not a
			// note, as T3 delivers it with the next turn that sends a prompt.
			const transfer =
				input.note === true
					? undefined
					: await this.#pendingContext(input.threadId).catch((error: unknown) => {
							this.#log.warn("pending context could not be built; it waits for the next message", { threadId: input.threadId, error: String(error) });
							return undefined;
						});
			const provenance = input.provenance ?? USER_WEB;
			const scheduledTaskId = SCHEDULED_MESSAGE_ID.exec(input.messageId)?.[1];
			const origin = input.origin ?? this.#messageOrigin(provenance, scheduledTaskId);
			const prefix = this.config.messagePrefix?.({
				provenance,
				...(input.client === undefined ? {} : { client: input.client }),
				...(origin === undefined ? {} : { origin }),
				automatic: input.automatic === true,
				messageId: input.messageId,
				at: Date.now(),
			});
			// Who sent it, when no person did: T3's sender note, unless the integrator's prefix replaces it; a scheduled
			// task still keeps the silent-finish note.
			const note = input.automatic === true || prefix !== undefined ? undefined : senderNote(provenance, input.messageId, input.text);
			const silent = prefix !== undefined && input.automatic !== true && scheduledTaskId !== undefined ? ({ type: "text" as const, text: SILENT_NOTE, hidden: true } as ContentBlock) : undefined;
			const sender: StopBy = { by: provenance.createdBy === "user" ? "user" : "agent" };
			// T3 commits a command's receipt with its message, so a command sent again is answered from its receipt
			// (`dispatchCommandWithReceipt`). Here the receipt is written after the message (`receipted`): a restart sent
			// again by a client after a host died between the two finds its message admitted, and the run that works is the
			// one it started. It is not stopped; the submission below admits nothing new.
			const restarts = input.mode === "restart" && busy && !(await this.#store.queue.admitted(head, input.commandId));
			const promptBlocks: ContentBlock[] = [...(note === undefined ? [] : [note]), ...(silent === undefined ? [] : [silent]), ...(transfer?.block === undefined ? [] : [transfer.block]), ...(attachmentBlocks ?? [])];
			const request = {
				threadId: input.threadId,
				conversationId: head,
				requestId: input.commandId,
				message: input.text,
				messageId: input.messageId,
				...(input.provenance === undefined ? {} : { provenance: input.provenance }),
				...(prefix === undefined ? {} : { prefix }),
				...(promptBlocks.length === 0 ? {} : { blocks: promptBlocks }),
				...(attachments === undefined || attachments.length === 0 ? {} : { attachments: [...attachments] }),
				// T3's composer context is JSON by construction: the contract decoded it from the wire.
				...(context === undefined ? {} : { context: context as unknown as JsonValue }),
				// The integrator's context for this message (memories) is asked for by the run that answers it
				// (`message-contexts.ts`), not here: a note or an automatic message gets none.
				...(this.messageContexts.active && input.note !== true && input.automatic !== true ? { awaitsContext: true } : {}),
			};
			// `restart` interrupts the active turn first; `steer` applies to it; while a run is live `start`/`queue`
			// become a follow-up. Each is one submission, keyed by the commandId for wire idempotency.
			await (async () => {
				if (input.note === true) return void (await this.#store.submit({ ...request, note: true }, undefined));
				if (restarts) {
					// The run ends and this message runs now; what was queued behind the run follows it. The calls it cuts off
					// say who did (`plainResults`), as a Stop's do, and the banner says what T3's says of such a stop.
					this.#stops.requested(input.threadId, state, sender, RESTART_STOP_MESSAGE);
					await this.#store.queue.abort({ threadId: input.threadId, conversationId: head });
					return void (await this.#store.queue.submitFirst(request));
				}
				// A thread that waits for a provider's limit to reset takes messages as a working one does: they wait their
				// turn, a steer for the run that is continued and the others behind it.
				const waits = !busy && record?.limitRecovery?.autoResume === true && record.limitRecovery.head === head;
				if (input.mode === "steer") await this.#store.submit(request, "steer", waits);
				else if ((busy || waits) && input.mode !== "restart") await this.#store.submit(request, "followUp", waits);
				else await this.#store.submit(request, undefined);
			})().catch((error: unknown) => {
				if (seeded) {
					void this.#titles.complete(input.threadId, input.commandId);
					// T3 stores the seed and the message in one command: a message that did not land leaves no seed title.
					if (this.#thread(input.threadId)?.title === seed) void this.#titles.store(input.threadId, previousTitle).catch(() => {});
				}
				throw error;
			});
			if (transfer !== undefined) {
				const sent = transfer.pending;
				await this.#store.updateRecord(input.threadId, (current) => {
					if (JSON.stringify(current.pendingContext) !== JSON.stringify(sent)) return false;
					delete current.pendingContext;
				});
			}
			if (seeded) this.#titles.generate(input.threadId, input.commandId, { reason: "first-message", messageId: input.messageId });
		} finally {
			release();
		}
	}

	// ---- titles (T3's Orchestrator `titleRegeneration` + ThreadTitleRegenerationService) ------------------------

	/** Does the thread's head carry a message yet (T3's `getMessageCount(threadId) > 0`)? */
	#hasMessages(state: ThreadView): boolean {
		return (state.result?.projection.messages.length ?? 0) > 0 || (state.view?.entries ?? []).some((entry) => USER_ENTRY_KINDS.has(entry.kind));
	}

	/** Show a thread again after a change no projection follows (its title, a title request, its sidebar state). */
	#republish(threadId: string): void {
		this.#views.get(threadId)?.recompute();
		this.#publishShell(threadId);
	}

	/**
	 * T3's text-generation model (Settings → the model for titles and other generated text), read at each use: the
	 * model it names when that is one of this host's (`pi` provider, in the catalog), with its thinking level. Unset — the
	 * stored default is T3's own, a Codex model — or a model this host lacks: `undefined`, and the caller uses the
	 * thread's model.
	 */
	textGenerationModel(): TextGenerationModel | undefined {
		const selection = this.config.settings.current().textGenerationModelSelection as { instanceId?: string; model?: string; options?: readonly { id: string; value: string | boolean }[] } | undefined;
		if (selection === undefined || selection.instanceId !== PROVIDER_INSTANCE_ID || selection.model === undefined) return undefined;
		const ref = splitSlug(selection.model);
		if (ref === undefined || this.#models.getModel(ref.provider, ref.modelId) === undefined) return undefined;
		const thinkingLevel = thinkingOf(selection.options);
		return { provider: ref.provider, modelId: ref.modelId, ...(thinkingLevel === undefined ? {} : { thinkingLevel }) };
	}

	/** The thread whose conversation this is now (its head), and where that thread came from. */
	threadOf(conversationId: number): ThreadOrigin | undefined {
		return this.#origin(this.#directory.find((candidate) => candidate.head === conversationId && candidate.deletedAt === null));
	}

	/** A thread's origin by its id (`threadOf`). */
	threadOrigin(threadId: string): ThreadOrigin | undefined {
		return this.#origin(this.#directory.find((candidate) => candidate.threadId === threadId && candidate.deletedAt === null));
	}

	#origin(thread: ThreadRecord | undefined): ThreadOrigin | undefined {
		if (thread === undefined) return undefined;
		const { parentThreadId, relationshipToParent, sideChat } = thread.lineage;
		return { threadId: thread.threadId, createdBy: thread.createdBy, creationSource: thread.creationSource, parentThreadId, relationshipToParent, sideChat: sideChat === true };
	}

	/**
	 * The models hidden from T3's model picker (Settings → Providers, a model's eye), as `provider/model` slugs, read at
	 * each use. T3 hides them from its picker only: a thread may still run on one.
	 */
	hiddenModels(): ReadonlySet<string> {
		const preferences = this.config.settings.current().providerModelPreferences as { readonly [instance: string]: { readonly hiddenModels?: readonly string[] } } | null | undefined;
		return new Set(preferences?.[PROVIDER_INSTANCE_ID]?.hiddenModels ?? []);
	}

	/** A user rename (T3's `thread.metadata.update` with `title`, or `T3Attachment.setTitle`): durable, and it cancels a
	 * pending generation (`titleRegeneration: null`). */
	async renameThread(threadId: string, title: string): Promise<void> {
		const trimmed = title.trim();
		if (trimmed === "") throw new CommandError("Thread title cannot be empty.");
		if (!this.hasThread(threadId)) throw new CommandError(`Unknown thread: ${threadId}`);
		this.#titles.cancel(threadId);
		await this.#titles.store(threadId, trimmed, true);
	}

	/** T3's `thread.metadata.update`: `title` renames; `regenerateTitle: true` starts a "regenerate" request (refused with
	 * no `titleThread` hook), `false` clears it. Fields this host has no backend for are refused. */
	async updateThreadMetadata(command: { commandId: string; threadId: string; title?: string; regenerateTitle?: boolean } & Record<string, unknown>): Promise<void> {
		// `continuation` (0.1.10) is the message a worktree move queues in the same commit: part of a git change too.
		const refused = ["linkedPullRequest", "branch", "worktreePath", "expectedBranch", "expectedWorktreePath", "expectedEmpty", "continuation"].filter((field) => command[field] !== undefined);
		if (refused.length > 0) {
			throw new CommandError(
				refused.includes("linkedPullRequest")
					? "Linking pull requests is not supported by pi-durable-t3."
					: `Updating ${refused.join(", ")} is not supported by pi-durable-t3 (no git here).`,
			);
		}
		if (command.regenerateTitle === true && this.config.titleThread === undefined) {
			throw new CommandError("Regenerating titles is not supported by this host (it has no title generator).");
		}
		if (!this.hasThread(command.threadId)) throw new CommandError(`Unknown thread: ${command.threadId}`);
		if (command.limitRecovery !== undefined) await this.#limits.configure(command.threadId, command.limitRecovery as RecoveryUpdate | null);
		if (command.title !== undefined) await this.renameThread(command.threadId, command.title);
		if (command.regenerateTitle === true) {
			this.#titles.begin(command.threadId, command.commandId, "regenerate");
			this.#titles.generate(command.threadId, command.commandId, { reason: "regenerate" });
		} else if (command.regenerateTitle === false) {
			this.#titles.cancel(command.threadId);
		}
	}

	/**
	 * Stop: shown at once, answered within `STOP_ADMIT_MS`. Every live task of the thread is marked aborted; the run ends
	 * when its tools have returned, which is at once for a tool that listens for its abort. The thread shows "Stopping"
	 * until then, and "not responding" past `Bridge.stopConfirmMs`. A run whose tasks have all ended already (its state
	 * written outside pi-durable) has nothing to abort, so Stop ends it (`Threads.endDeadRun`). `by`: who asked, a person
	 * unless said; T3's banner says it, and so do the calls the stop cuts off (`Stops`). `thread`: the thread's Stop,
	 * which stops the work it started too; a person's always is, an agent's when it asks (T3's `stop`).
	 */
	async interrupt(threadId: string, by: StopBy = { by: "user" }, thread = by.by === "user"): Promise<void> {
		const release = this.acquire(threadId);
		// The thread's Stop stops the work the thread started too (the thread tools' children), as T3's stops its delegated
		// tasks; told first, so their reports to it are dropped before its own wait for them ends.
		if (thread) for (const listener of this.#outsideListeners) listener.stopped?.(threadId, by);
		try {
			// A thread that waits for its provider's limit has no run to end: the Stop ends the wait, or the reset would
			// continue the thread after it was stopped. First, since it needs the thread's record only, not its view.
			await this.#limits.stopped(threadId);
			const state = this.#viewOf(threadId);
			// Await the loaded head and let a failure surface, rather than returning quietly and leaving a stale run going.
			const head = await state.head();
			const input = { threadId, conversationId: head };
			this.#stops.requested(threadId, state, by);
			// The abort resolves once every task it marked has ended, so a tool that does not listen would hold the answer.
			// Its failure surfaces when it fails at once; a later one is logged.
			const aborting = this.#store.queue.abort(input, true).then(
				() => undefined,
				(error: unknown) => (error instanceof Error ? error : new Error(String(error))),
			);
			const early = await Promise.race([aborting, new Promise<"waiting">((resolve) => setTimeout(() => resolve("waiting"), STOP_ADMIT_MS).unref())]);
			if (early instanceof Error) throw early;
			if (early === "waiting") {
				void aborting.then((error) => {
					if (error !== undefined) this.#log.warn("stop: the abort failed", { threadId, error: error.message });
				});
			}
			const ended = await this.#store.queue.endDeadRun(input);
			if (ended.run !== undefined || ended.compactions.length > 0) {
				this.#log.warn("stop: ended work whose tasks had already ended (its state was changed outside pi-durable)", { threadId, conversationId: head, runTask: ended.run, compactionTasks: ended.compactions });
			}
		} finally {
			release();
		}
	}

	/** A selection's "Priority" choice (`priorityChoice`), an unknown value refused as a command's error. */
	#priorityChoice(options: readonly { id: string; value: string | boolean }[] | undefined): Priority | null | undefined {
		try {
			return priorityChoice(options);
		} catch (error) {
			throw new CommandError((error as Error).message);
		}
	}

	/** A "Priority" choice, kept on the thread's record: Inherited (`null`) clears it. A selection that names none (a
	 * message on a model without the option) keeps the thread's. */
	async #applyPriority(threadId: string, choice: Priority | null): Promise<void> {
		await this.updateThreadRecord(threadId, (record) => {
			if ((record.priority ?? null) === choice) return false;
			if (choice === null) delete record.priority;
			else record.priority = choice;
		});
	}

	/** `T3Attachment.requestPriority`: a thread's priority in the requests pi gives a `priority` field. */
	requestPriority(): Extension {
		return priorityExtension({
			priorityOf: (conversationId) => {
				const threadId = this.threadOf(conversationId)?.threadId;
				const priority = threadId === undefined ? undefined : threadPriority(threadId, (id) => this.#thread(id));
				return priority === undefined ? undefined : PRIORITIES[priority];
			},
		});
	}

	/** `T3Attachment.plainResults`: tool results with their notes as plain lines, and who stopped a call. */
	plainResults(registry: RegistryReader): Extension {
		return plainResultsExtension({
			registry,
			log: this.#log,
			stopOf: (conversationId) => {
				const threadId = this.threadOf(conversationId)?.threadId;
				return threadId === undefined ? undefined : this.#stops.underWay(threadId);
			},
		});
	}

	/** The messages waiting in a thread's inbox, steers among them (`ThreadQueue.waiting`). */
	waitingMessages(threadId: string) {
		return this.#store.queue.waiting(threadId);
	}

	async cancelQueued(threadId: string, runId: string): Promise<void> {
		const release = this.acquire(threadId);
		try {
			await this.#store.queue.cancelQueued(threadId, runId);
		} finally {
			release();
		}
	}

	async editQueued(threadId: string, runId: string, text: string, attachments?: readonly { id: string; name: string; mimeType: string; sizeBytes: number }[]): Promise<void> {
		const release = this.acquire(threadId);
		try {
			await this.#store.queue.editQueued(threadId, runId, text, attachments === undefined ? undefined : [...attachments]);
		} finally {
			release();
		}
	}

	async promoteQueued(threadId: string, runId: string): Promise<void> {
		const release = this.acquire(threadId);
		try {
			await this.#store.queue.promoteQueued(threadId, runId);
		} finally {
			release();
		}
	}

	async startQueued(threadId: string, runId: string | undefined, requestId: string): Promise<void> {
		const release = this.acquire(threadId);
		try {
			await this.#store.queue.startQueued(threadId, runId, requestId);
			// The queue was started by hand: the thread no longer waits for a limit to reset.
			if (this.#thread(threadId)?.limitRecovery !== undefined) await this.#store.updateRecord(threadId, (record) => void delete record.limitRecovery);
		} finally {
			release();
		}
	}

	/**
	 * T3's `checkpoint.rollback`: fork the head before the reverted turn and move the thread there. The outcome is kept on
	 * the thread record, and the reverted runs are read back from the head it left (`#rolledBack`).
	 */
	async rollback(input: { threadId: string; commandId: string; checkpointId: string; restoreFiles: boolean }) {
		const release = this.acquire(input.threadId);
		const state = this.#viewOf(input.threadId);
		const failure = await (async (): Promise<string | null> => {
			if (input.restoreFiles) return "pi-durable-t3 does not restore files; use “Revert and keep changes”.";
			const { runs } = await this.projection(input.threadId);
			if (runs.some((run) => run.status === "running")) return "Interrupt the current turn before reverting.";
			// Map the checkpoint to the user entry to fork at (see `undoTarget`); rewind forks just before it.
			const target = undoTarget(runs, input.checkpointId);
			if ("unknown" in target) return `Unknown checkpoint ${input.checkpointId}.`;
			if ("nothing" in target) return "Nothing to revert.";
			const expectedHead = await state.head();
			// The commandId is the rewind's requestId, so the host dedups a retry to one fork (design.md, Invariants).
			const fork = await this.#store.rewind({ threadId: input.threadId, expectedHead, entryId: target.entryId, requestId: input.commandId });
			// Shown before it is answered, so a message sent next is not given the conversation the thread just left.
			if ((await this.#store.thread(input.threadId))?.head === fork) await state.shows(fork);
			this.#log.info("rewound thread", { threadId: input.threadId, checkpointId: input.checkpointId });
			return null;
		})().catch((error: unknown) => (error as Error).message || "Rewind failed.");
		try {
			await this.#store.recordRollback(input.threadId, input.commandId, failure);
		} finally {
			release();
		}
	}

	/** T3's `thread.fork`: a new thread continuing from a run's last durable entry (for a `latest_stable` fork, the newest
	 * completed run's). A synthetic run anchored by a compaction summary has no user turn to rewind to, but its
	 * last kept entry is still a valid fork point. The client names the target id, so a retried command returns the
	 * same thread. */
	async forkThread(input: {
		sourceThreadId: string;
		targetThreadId: string;
		runId?: string | undefined;
		title?: string | undefined;
		provenance?: Provenance;
		/** A child that starts with its parent's history (`thread_prompt` with `fork`). */
		child?: { readonly spawn: Spawn; readonly nodeId: string };
		/** T3's side chat: hidden in lists, forked at the latest finished turn (or empty while the first one runs). */
		sideChat?: boolean;
	}): Promise<string> {
		if (SESSION_ID.test(input.targetThreadId) === false) throw new CommandError(`Invalid thread id: ${input.targetThreadId}`);
		const sideChat = input.sideChat === true;
		if (sideChat) {
			// T3's ThreadForkService: side chats do not nest, and a subagent starts none.
			const record = this.#thread(input.sourceThreadId);
			if (record === undefined) throw new CommandError(`Thread ${input.sourceThreadId} was deleted.`);
			if (record.lineage.sideChat === true) throw new CommandError("A side chat cannot start another side chat.");
			if (record.lineage.relationshipToParent === "subagent") throw new CommandError("A subagent cannot start a side chat.");
		}
		const source = await this.projection(input.sourceThreadId);
		// T3's `latest_stable` is the newest completed run; a side chat opened during the first turn has none.
		const run =
			input.runId !== undefined
				? source.forkRuns.find((candidate) => candidate.runId === input.runId)
				: source.forkRuns.findLast((candidate) => candidate.status === "completed");
		if (run === undefined && !(sideChat && input.runId === undefined)) throw new CommandError(`No stable source run was found for fork source ${input.runId === undefined ? "latest_stable" : "run"}.`);
		// T3's `isForkableSourceRunStatus` and `forkableSourceRunStatusError` (ThreadForkService.ts).
		if (run !== undefined && !["completed", "waiting", "failed", "interrupted", "cancelled"].includes(run.status)) throw new CommandError(`Fork source run ${run.runId} is ${run.status}; in-progress and rolled-back runs cannot be forked.`);
		await this.#store.fork({
			sourceThreadId: input.sourceThreadId,
			targetThreadId: input.targetThreadId,
			entryId: run?.lastEntryId,
			...(run === undefined ? {} : { runId: run.runId }),
			...(sideChat ? { sideChat: true } : {}),
			provenance: input.provenance ?? USER_WEB,
			...(input.title === undefined ? {} : { title: input.title }),
			...(input.child === undefined ? {} : { child: input.child }),
		});
		return input.targetThreadId;
	}

	/** T3's `thread.delete`: its side chats and the subagents working for it go with it, nested ones too (T3 0.1.14's
	 * `liveDeletionCascadeIds`, by lineage, parents before their children); a fork stays. With `onlyIfUnused` (a side
	 * chat that failed to start) a thread that has a run or a message of its own stays. */
	async deleteThread(threadId: string, options: { readonly onlyIfUnused?: boolean } = {}): Promise<void> {
		if (options.onlyIfUnused === true) {
			const { projection } = await this.projection(threadId);
			if (projection.runs.length > 0 || projection.messages.length > 0) return;
		}
		const nested = this.#directory.filter((thread) => (thread.lineage.sideChat === true || thread.lineage.relationshipToParent === "subagent") && thread.lineage.parentThreadId === threadId).map((thread) => thread.threadId);
		this.#titles.forget(threadId);
		await this.#store.remove(threadId);
		this.#forget(threadId, new CommandError(`Thread ${threadId} was deleted`));
		this.#commands.forget(threadId);
		this.approvals.forget(threadId);
		for (const listener of this.#deletedListeners) listener(threadId);
		for (const child of nested) if (this.hasThread(child)) await this.deleteThread(child);
	}

	/**
	 * T3's `thread.merge_back` ("Bring back"): a fork's conversation through one of its finished runs goes to the thread
	 * it forked from, with that thread's next message (`ThreadRecord.pendingContext`). T3's refusals: only into the
	 * thread it forked from, not while that thread works or has a queue, and not over another fork's pending context; a
	 * newer one from the same fork replaces it.
	 */
	async mergeBack(input: { sourceThreadId: string; targetThreadId: string; sourcePoint: { type: "latest_stable" } | { type: "run"; runId: string } | { type: "checkpoint"; checkpointId: string } }): Promise<void> {
		const release = this.acquire(input.targetThreadId);
		try {
			const source = this.#thread(input.sourceThreadId);
			if (source === undefined) throw new CommandError(`Unknown thread: ${input.sourceThreadId}`);
			if (source.lineage.relationshipToParent !== "fork" || source.lineage.parentThreadId !== input.targetThreadId) {
				throw new CommandError(`Thread ${input.sourceThreadId} is not a fork of ${input.targetThreadId}.`);
			}
			const target = this.#thread(input.targetThreadId);
			if (target === undefined) throw new CommandError(`Unknown thread: ${input.targetThreadId}`);
			// T3 0.1.12: nothing is brought back into a thread put away.
			if (target.archivedAt !== undefined) throw new CommandError(`Thread ${input.targetThreadId} is archived or deleted.`);
			const { projection: targetProjection } = await this.projection(input.targetThreadId);
			if (targetProjection.runs.some(isActiveRun)) {
				throw new CommandError("Finish or stop the target thread's active work and clear its queue before merging back.");
			}
			const pending = target.pendingContext;
			if (pending !== undefined && !(pending.type === "merge_back" && pending.sourceThreadId === input.sourceThreadId)) {
				throw new CommandError(`Thread ${input.targetThreadId} already has pending context from another side chat or fork. Send a message there first.`);
			}
			const { projection } = await this.projection(input.sourceThreadId);
			const own = ownRuns(projection, source.forkedFrom?.type === "run" ? source.forkedFrom.runId : undefined);
			const point = input.sourcePoint;
			const run =
				point.type === "run"
					? own.find((candidate) => (candidate.id as string) === point.runId)
					: point.type === "checkpoint"
						? own.find((candidate) => candidate.id === projection.checkpoints.find((checkpoint) => (checkpoint.id as string) === point.checkpointId)?.runId)
						: own.findLast((candidate) => candidate.status === "completed");
			if (run === undefined) throw new CommandError(`No stable source run was found for merge-back source ${point.type}.`);
			if (run.status !== "completed") throw new CommandError(`Merge-back source run ${run.id} is ${run.status}; only provider-finished runs are supported.`);
			await this.#store.updateRecord(input.targetThreadId, (record) => {
				record.pendingContext = { type: "merge_back", sourceThreadId: input.sourceThreadId, runId: run.id as string };
			});
			this.#log.info("fork brought back", { from: input.sourceThreadId, to: input.targetThreadId, runId: run.id });
		} finally {
			release();
		}
	}

	/** The context a thread's pending transfer gives its next message, as a hidden block shown as a row, or nothing when
	 * there is none. A fork brought back that is gone since gives nothing, and the transfer is dropped. */
	async #pendingContext(threadId: string): Promise<{ readonly pending: PendingContext; readonly block: ContentBlock | undefined } | undefined> {
		const record = this.#thread(threadId);
		const pending = record?.pendingContext;
		if (record === undefined || pending === undefined) return undefined;
		const forkedFromRun = (thread: Thread) => (thread.forkedFrom?.type === "run" ? thread.forkedFrom.runId : undefined);
		const block = (text: string, name: string, input: Record<string, string>): ContentBlock => ({ type: "text", text, hidden: true, shownAs: { name, input } });
		if (pending.type === "side_chat") {
			const parentId = record.lineage.parentThreadId;
			if (parentId === null || !this.hasThread(parentId)) return { pending, block: undefined };
			const { projection } = await this.projection(parentId);
			return { pending, block: block(sideChatNote(parentId, projection, forkedFromRun(record)), SIDE_CHAT_ROW, { threadId: parentId, title: projection.thread.title }) };
		}
		const source = this.#thread(pending.sourceThreadId);
		if (source === undefined) {
			this.#log.warn("the fork brought back is gone; nothing is added", { threadId, from: pending.sourceThreadId });
			return { pending, block: undefined };
		}
		const { projection } = await this.projection(pending.sourceThreadId);
		const text = mergeBackContext({ threadId: source.threadId, title: source.title, sideChat: source.lineage.sideChat === true }, projection, forkedFromRun(source), pending.runId);
		return { pending, block: block(text, MERGE_BACK_ROW, { threadId: source.threadId, title: source.title }) };
	}

	/** A thread was deleted (T3's `scheduled-tasks.cleanup` effect of a thread deletion hangs off this). */
	onThreadDeleted(listener: (threadId: string) => void): () => void {
		this.#deletedListeners.add(listener);
		return () => this.#deletedListeners.delete(listener);
	}

	/**
	 * T3's `orchestration.searchThreads`, answered from the host's threads (`Threads.search`, whose scan lives in the
	 * threads layer). The result is T3's shape: message timestamps cross the wire as ISO, the same conversion the projection
	 * makes; the matching, ranking and snippets are T3's (`t3/thread-search.ts`). `projectIds`: only those projects'
	 * threads (T3 0.1.14). An agent's `thread_search` is `searchForAgent`.
	 */
	async searchThreads(query: string, limit: number, projectIds?: readonly string[]): Promise<OrchestrationSearchThreadsResult> {
		const matches = await this.#store.search(query, limit, projectIds);
		return {
			matches: matches.map((match) => ({
				threadId: match.threadId,
				projectId: match.projectId,
				source: match.source,
				snippet: match.snippet,
				messageCreatedAt: match.messageCreatedAt === null ? null : new Date(match.messageCreatedAt).toISOString(),
				quality: match.quality,
				hits: match.hits,
				...(match.messageId === undefined ? {} : { messageId: match.messageId }),
			})),
		} as unknown as OrchestrationSearchThreadsResult;
	}

	/** Native-shaped agent search for `/mcp` and local `thread_search`: titles/project, then plain messages. */
	searchThreadsForAgent(query: string, options: { readonly limit?: number; readonly projectId?: string } = {}) {
		return this.#store.searchThreadsForAgent(query, options);
	}

	/** The older richer agent search helper (`Threads.searchForAgent`); not the `thread_search` tool. */
	searchForAgent(query: string, options: AgentSearchFilter & { readonly limit: number; readonly offset: number }) {
		return this.#store.searchForAgent(query, options);
	}

	async close(): Promise<void> {
		// Shutdown cancels the title work it started: the hook's model call stops, and nothing lands on a closed host.
		this.#titles.close();
		this.#stops.close();
		clearInterval(this.#memoryTimer);
		await this.automations.close();
		for (const entry of this.#promptProcessing.values()) {
			if (entry.refreshTimer !== undefined) clearTimeout(entry.refreshTimer);
			if (entry.showTimer !== undefined) clearTimeout(entry.showTimer);
		}
		this.#promptProcessing.clear();
		this.#promptSessions.clear();
		this.#llamaHosts.clear();
		this.#restoreModelsProgress?.();
		this.#restoreModelsProgress = undefined;
		this.#closed = true;
		this.sidebar.close();
		this.#idle.close();
		this.#limits.close();
		this.#settingsStop?.();
		await this.#taskWatch?.stop().catch(() => {});
		this.#runHolds.clear();
		for (const view of this.#views.values()) view.release();
		this.#changeStop?.();
		this.#registryStop?.();
	}
}
