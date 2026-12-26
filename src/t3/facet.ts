// Boot the T3 facet: the auth store, model catalog and bridge (over the threads layer), then the Effect HTTP/`/ws` server.
import type { ApprovalRequests } from "./approvals.ts";
import { createServer } from "node:http";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import type { Models } from "@earendil-works/pi-ai";
import type { Extension, RegistryReader } from "@earendil-works/pi-durable";
import type { ThreadOrigin, Threads } from "../threads.ts";
import { AuthStore } from "./auth.ts";
import { Attachments } from "./attachments.ts";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Bridge } from "./bridge.ts";
import type { BridgeConfig } from "./config.ts";
import { makeServerLayer } from "./http.ts";
import { PreviewSessions } from "./preview.ts";
import { TerminalSessions } from "./terminal.ts";
import type { Logger } from "./logging.ts";
import type { MessageContext } from "./message-context.ts";
import { WorkspaceFiles } from "./files.ts";
import { WorkspaceAssets } from "./workspace-assets.ts";
import type { ModelCatalog } from "./models.ts";
import { ScheduledTasks, scheduledTaskDispatch } from "./scheduled-tasks.ts";
import { ThreadOps } from "./thread-ops.ts";
import { SecretRequests } from "./secret-requests.ts";
import type { SecretSink } from "./secret-sink.ts";
import { threadToolsExtension } from "./thread-tools.ts";
import { htmlToolsExtension } from "./html-tools.ts";
import { Orchestration } from "./orchestration.ts";
import { UserNotifications } from "./user-notifications.ts";
import type { TextGenerationModel } from "./title-thread.ts";
import { messageOf } from "../host-errors.ts";

type FacetHandle = {
	/** Resolves with the port the listener ACTUALLY got, once it is listening; rejects with the bind error (e.g.
	 * `EADDRINUSE`). The bound port, not the configured one: with port 0 the two differ. */
	readonly ready: Promise<number>;
	/** Resolves when the server fiber ENDS on its own after `ready`; what to do about it is the integrator's policy —
	 * the library never kills the process. */
	readonly closed: Promise<void>;
	close(): Promise<void>;
	/** A user rename of a thread (`T3Attachment.setTitle`). */
	setTitle(threadId: string, title: string): Promise<void>;
	/** The `request_secret` tool, saving into `sink` (`T3Attachment.secretRequests`). */
	secretRequests(sink: SecretSink): Extension;
	/** The `ask_user` tool (`T3Attachment.askUser`). */
	askUser(): Extension;
	/** The commands that wait in the queue (`T3Attachment.queuedCommands`). */
	queuedCommands(): Extension;
	/** The prompt-processing hooks (`T3Attachment.promptProcessing`). */
	promptProcessing(): Extension;
	/** The automation engine and tools (`T3Attachment.automations`). */
	automations(): Extension;
	/** Tool results with their notes as plain lines (`T3Attachment.plainResults`). */
	plainResults(registry: RegistryReader): Extension;
	/** Each thread's priority in its requests (`T3Attachment.requestPriority`). */
	requestPriority(): Extension;
	/** A message's context from the integrator (`T3Attachment.messageContext`). */
	messageContext(messageContext: MessageContext): Extension;
	/** The thread tools as an extension (`T3Attachment.threadTools`). */
	threadTools(options?: { readonly callers?: readonly ("model" | "tools")[] }): Extension;
	/** T3's html tools as an extension (`T3Attachment.htmlTools`). */
	htmlTools(options?: { readonly callers?: readonly ("model" | "tools")[] }): Extension;
	readonly orchestration: Orchestration;
	/** T3's text-generation model, when it names one of this host's (`Bridge.textGenerationModel`). */
	textGenerationModel(): TextGenerationModel | undefined;
	/** The models hidden from T3's model picker (`Bridge.hiddenModels`). */
	hiddenModels(): ReadonlySet<string>;
	/** The thread a conversation belongs to (`Bridge.threadOf`). */
	threadOf(conversationId: number): ThreadOrigin | undefined;
	/** A thread's origin by its id (`Bridge.threadOrigin`). */
	threadOrigin(threadId: string): ThreadOrigin | undefined;
	/** An approval a host's gate asks for (`approvals.ts`). */
	requestApproval: ApprovalRequests["ask"];
	/** Send the notifications that wait (`T3Attachment.flushNotifications`). */
	flushNotifications(): Promise<void>;
	/** The preview browser, when configured. */
	readonly preview?: PreviewSessions;
};

export function startFacet(deps: {
	threads: Threads;
	models: Models;
	catalog: ModelCatalog;
	log: Logger;
	config: BridgeConfig;
}): FacetHandle {
	const { catalog, log, config } = deps;
	const auth = new AuthStore(config.stateDir, { tokenTtlSeconds: config.tokenTtlSeconds });
	// Attachments live in the environment (`attachmentsDir`); their URLs are signed with the auth store's durable key.
	// Without a dir, the host takes none.
	const attachments =
		config.attachmentsDir === undefined
			? undefined
			: new Attachments({ stateDir: config.stateDir, signer: auth, env: config.env, dir: config.attachmentsDir, context: config.context ?? BACKGROUND_CONTEXT });

	const bridge = new Bridge(config, log, deps.threads, deps.models, attachments);
	// Listening before the bridge reads its threads: what each says at its first sight is what was told before.
	const userNotifications = config.notifyUser === undefined ? undefined : new UserNotifications(bridge, auth.environmentId, config.notifyUser, log);
	const preview = config.preview === undefined ? undefined : new PreviewSessions(config.preview, log);
	const terminal = new TerminalSessions({ stateDir: config.stateDir, log, ...(config.terminal === undefined ? {} : { backend: config.terminal }) });
	// Read before the host is ready (tasks the host cannot read stop it), polled while the facet runs.
	const scheduledTasks = new ScheduledTasks({ harness: deps.threads.harness, dispatch: scheduledTaskDispatch(bridge), log, ...(bridge.config.webhookOrigin === undefined ? {} : { webhookOrigin: bridge.config.webhookOrigin }) });
	bridge.start();
	scheduledTasks.start();
	// T3 deletes the tasks bound to a deleted thread (the thread deletion's `scheduled-tasks.cleanup` effect).
	bridge.onThreadDeleted((threadId) => {
		void scheduledTasks.deleteForThread(threadId).catch((error: unknown) =>
			log.warn("could not delete the scheduled tasks of a deleted thread", { threadId, error: messageOf(error) }),
		);
		void preview?.closeThread(threadId).catch((error: unknown) =>
			log.warn("could not close the preview tabs of a deleted thread", { threadId, error: messageOf(error) }),
		);
		void terminal.close({ threadId, deleteHistory: true }).catch((error: unknown) =>
			log.warn("could not close the terminals of a deleted thread", { threadId, error: messageOf(error) }),
		);
	});
	const stopTerminalSettle = bridge.onShell((item) => {
		if (item.kind === "thread.updated" && item.thread.settledAt !== undefined) {
			void terminal.closeOnSettle(item.thread.id).catch((error: unknown) =>
				log.warn("could not close settled terminals", { threadId: item.thread.id, error: messageOf(error) }),
			);
		}
	});

	// Bind eagerly: await "listening" before the host prints "ready", and surface a bind error to the caller. Keep the
	// launch fiber — `close()` interrupts it to release the port.
	const httpServer = createServer();
	const ready = new Promise<number>((resolve, reject) => {
		httpServer.once("listening", () => {
			const address = httpServer.address();
			// A listener that is up has an address; anything else is a broken contract, not a port to report.
			if (typeof address === "object" && address !== null) resolve(address.port);
			else reject(new Error("HTTP server is listening with no bound address."));
		});
		httpServer.once("error", (error) => reject(error));
	});
	const secretRequests = new SecretRequests(
		{ harness: () => deps.threads.harness, liveCall: (threadId, callId) => bridge.liveCall(threadId, callId), hasThread: (threadId) => bridge.hasThread(threadId) },
		{ onSaved: (threadId) => bridge.sidebar.wakeForSavedSecret(threadId) },
	);
	// Threads that drive threads (`thread_prompt` and the rest); its followers deliver the reports the last process owed.
	const orchestration = new Orchestration(bridge, log, auth.environmentId);
	orchestration.start();
	const files = new WorkspaceFiles({ env: config.env, ...(config.context === undefined ? {} : { context: config.context }), roots: () => bridge.workspaceRoots() });
	const assets = new WorkspaceAssets({ env: config.env, ...(config.context === undefined ? {} : { context: config.context }), roots: () => bridge.workspaceRoots(), signer: auth, toolImage: (threadId, itemId, index) => bridge.toolOutputImage(threadId, itemId, index), threadFolder: (threadId) => bridge.threadFolder(threadId) });
	const serverFiber = Effect.runFork(Layer.launch(makeServerLayer({ bridge, auth, catalog, log, httpServer, attachments, assets, scheduledTasks, automations: bridge.automations, files, preview, terminal, ...(config.dictation === undefined ? {} : { dictation: config.dictation }), secretRequests, userNotifications })) as Effect.Effect<never>);
	let closing = false;
	// Armed only after `ready` (a bind failure rejects `ready` instead): a server that stops serving is the integrator's
	// call, never the library's.
	const closed = new Promise<void>((resolve) => {
		void ready.then(() =>
			void Effect.runPromise(Fiber.await(serverFiber)).then((exit) => {
				if (closing) return;
				// Why it stopped, in full: without it the host only says that it cannot serve.
				log.warn("t3 facet stopped; the host cannot serve", Exit.isFailure(exit) ? { cause: Cause.pretty(exit.cause) } : {});
				resolve();
			}),
		);
	});

	return {
		// Ready once listening and once the scheduled tasks are read: a host that cannot read its tasks does not start.
		ready: Promise.all([ready, scheduledTasks.load()]).then(([port]) => port),
		closed,
		...(preview === undefined ? {} : { preview }),
		setTitle: async (threadId, title) => {
			await bridge.loaded();
			await bridge.renameThread(threadId, title);
		},
		secretRequests: (sink) => secretRequests.extension(sink),
		askUser: () => bridge.userInput.extension(),
		messageContext: (messageContext) => bridge.messageContexts.extension(messageContext),
		queuedCommands: () => bridge.queuedCommands.extension(),
		promptProcessing: () => bridge.promptProcessing.extension(),
		automations: () => bridge.automations.extension(),
		plainResults: (registry) => bridge.plainResults(registry),
		requestPriority: () => bridge.requestPriority(),
		threadTools: (options) => threadToolsExtension(bridge, orchestration, { ...options, ops: new ThreadOps(bridge, auth.environmentId, log, scheduledTasks) }),
		htmlTools: (options) => {
			// A page is kept where attachments are: without `attachmentsDir` there is nowhere to keep one.
			if (attachments === undefined) throw new Error("htmlTools needs attachT3's attachmentsDir: published pages are kept there.");
			return htmlToolsExtension(
				{
					threads: deps.threads,
					threadIdOf: (conversationId) => bridge.threadIdForConversation(conversationId),
					attachments,
					env: config.env,
					context: config.context ?? BACKGROUND_CONTEXT,
					...(preview === undefined ? {} : { browser: () => preview.browser() }),
					previewThemes: bridge.previewThemes,
				},
				options,
			);
		},
		orchestration,
		textGenerationModel: () => bridge.textGenerationModel(),
		hiddenModels: () => bridge.hiddenModels(),
		threadOf: (conversationId) => bridge.threadOf(conversationId),
		threadOrigin: (threadId) => bridge.threadOrigin(threadId),
		requestApproval: (api, ask, context) => bridge.approvals.ask(api, ask, context),
		flushNotifications: async () => {
			await userNotifications?.flush();
		},
		close: async () => {
			closing = true;
			// What still waits to be told is sent while the rest closes, and waited for last: a slow send holds nothing up.
			const told = userNotifications?.close();
			orchestration.close();
			stopTerminalSettle();
			await scheduledTasks.stop();
			await preview?.closeAll();
			await terminal.dispose();
			await files.close();
			await bridge.close();
			// Interrupting the launch fiber runs the server layer's finalizers, which close the listener and release the port.
			await Effect.runPromise(Fiber.interrupt(serverFiber) as Effect.Effect<never>);
			await told;
		},
	};
}
