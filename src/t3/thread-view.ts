// One open thread: the watch on its head conversation, the projection of each view, and the stream its subscribers
// read. It lives while it is held (a command, a read, a subscriber) and for a short idle time after; released, it keeps
// nothing but the small documents the shell reads. Everything it shows is derived from stored state: the head's view,
// the history above a compaction, and the runs the head's undos rolled back.
import { entryChars, type ViewMemory } from "./memory-report.ts";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { type CompactionFailure, type Conversation, type ConversationId, ConversationTranscript, type Cursor, type Harness, type TaskRecord, type TranscriptView, type WatchHandle } from "@earendil-works/pi-durable";
import { type ImageAt, imageDataOf, withoutImageData } from "./image-data.ts";
import * as DateTime from "effect/DateTime";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import type { AppliedUndo } from "../threads.ts";
import { CommandError } from "./errors.ts";
import type { Logger } from "./logging.ts";
import type { ConversationView, EntryRecord, ModelRef } from "./model-types.ts";
import { type CompactOutcome, type CompactOutcomes, type ProjectionResult, projectThread, type ThreadMeta, type TurnItemOrdinals } from "./projection.ts";
import { isCompactCommandEntry } from "./runs.ts";
import { decideThreadResume, THREAD_RESUME_MAX_REPLAY_EVENTS } from "./t3-server.ts";
import { diffProjection, eventItem, type ThreadStreamItem } from "./thread-stream.ts";
import { type RolledBackRun, rolledBackRuns, undoneHeads } from "./undo.ts";
import { messageOf } from "../host-errors.ts";

/** What a thread subscriber is sent: a whole projection (formatted per subscriber), or events. */
export type StreamUpdate =
	| { readonly kind: "snapshot"; readonly sequence: number; readonly projection: OrchestrationV2ThreadProjection }
	| { readonly kind: "events"; readonly items: readonly ThreadStreamItem[] };

/** The stream as subscribers were last brought to it. */
type StreamState = { readonly sequence: number; readonly projection: OrchestrationV2ThreadProjection };

/** A model the host offers, with what it accepts. */
export type CatalogEntry = {
	provider: string;
	modelId: string;
	input: string[];
	contextWindow: number;
	/** How long the provider keeps a prompt cache entry, in seconds, by retention (pi-ai's `Model.promptCache`). */
	promptCache?: { readonly short?: number; readonly long?: number };
	/** pi sends the model a `priority` field: the thread's priority is reported for it (`priority.ts`). */
	priority?: true;
};

/** The head conversation's model and thinking level. */
type Configuration = { model: ModelRef | null; thinkingLevel: string };

/** What a thread view needs from the host. */
export interface ThreadViewHost {
	readonly harness: Harness;
	readonly log: Logger;
	/** The conversation the thread shows now (its head), if it has one. */
	head(threadId: string): number | undefined;
	/** The thread's applied undos, from its record. */
	undos(threadId: string): readonly AppliedUndo[];
	catalog(): CatalogEntry[];
	/** The thread's metadata, from its record and (when given) this view. */
	meta(threadId: string, view: ThreadView | undefined): ThreadMeta;
	nextSequence(): number;
	/** After every projection: `loaded` for the first one of an open, `settled` when a run just ended. */
	projected(view: ThreadView, change: { readonly loaded: boolean; readonly settled: boolean }): void;
	/** The thread's last subscriber left, or it was released: answers shown in memory only are forgotten, so switching
	 * away and back starts clean. */
	unwatched(threadId: string): void;
}

interface StreamSubscriber {
	readonly update: (update: StreamUpdate) => void;
	/** Set until the subscriber got its first update: the sequence it resumes after, or `null` for a snapshot. */
	pending: { readonly afterSequence: number | null } | undefined;
}

/** The watch on the head while the thread is open. A head switch (undo, fork promotion) restarts it on the new head. */
interface Follower {
	head: number | undefined;
	watch: WatchHandle<ConversationView> | undefined;
	/** The head's whole transcript, image data left in the store: what the watch's window showed, and pages read before it. */
	transcript: ConversationTranscript | undefined;
	/** The transcript's items last turned into entries, and those entries. */
	itemsOf: readonly unknown[] | undefined;
	entries: EntryRecord[];
	/** Bumped on every head switch, so a callback of a superseded watch changes nothing. */
	generation: number;
	/** Bumped on every view, so a slow history load cannot overwrite a newer view. */
	viewSeq: number;
	/** The view entries last split (`splitTranscript`), and the split: the active context and the history before it. */
	splitOf: readonly unknown[] | undefined;
	active: EntryRecord[];
	history: EntryRecord[];
	/** The head's `pi.agent` document as last read; its configuration is re-read only when it changes. */
	agentKey: string | undefined;
	/** How each `/compact` ended that wrote no summary, by its entry id (`CompactOutcomes`): final, so read once. */
	compactOutcomes: Map<number, CompactOutcome>;
	/** What the outcomes were last looked up for; looked up again only when it changes. */
	compactOutcomesKey: string | undefined;
	closed: boolean;
}

/** T3's coalescing window for live updates (`ThreadLiveEventCoalescer`): changes within it go out as one batch. */
const FLUSH_MS = 50;
/** The replay T3 allows before it sends a snapshot instead (`ThreadStream.ts`). */
const MAX_LOG_EVENTS = THREAD_RESUME_MAX_REPLAY_EVENTS;
/** How long a thread nobody holds stays open. */
const IDLE_MS = 30_000;

/** The view of a head conversation that does not exist: no entries, no docs. */
const EMPTY_VIEW = { conversation: {}, entries: [], docs: {} } as unknown as ConversationView;

/**
 * The watch's window: the newest entries, for what changes. The projection reads the whole transcript, which the view
 * keeps itself (`Follower.transcript`), without image data (`image-data.ts`); pi-durable's view holds its window as
 * stored, so a window over the whole transcript would keep every image's data in memory while the thread is open.
 */
const LIVE_WINDOW = { min: 20, max: 40 };
/** Entries read per page when the transcript is filled in: its start on open, and a gap after a stall. */
const PAGE_SIZE = 500;

/** A conversation's whole transcript, oldest first, without image data: its fork-aware history. */
async function wholeTranscript(conversation: Conversation): Promise<EntryRecord[]> {
	const entries: EntryRecord[] = [];
	let cursor: Parameters<Conversation["entries"]>[2];
	do {
		const page = await conversation.entries({ order: "ascending" }, PAGE_SIZE, cursor, BACKGROUND_CONTEXT);
		entries.push(...(page.items as unknown as EntryRecord[]).map(withoutImageData));
		cursor = page.next;
	} while (cursor !== undefined);
	return entries;
}

/** A transcript of `conversation` that keeps what it reads without image data. */
function transcriptOf(conversation: Conversation): ConversationTranscript {
	return new ConversationTranscript(
		async (query, limit, context) => {
			const page = await conversation.entries(query, limit, undefined, context);
			return { ...page, items: page.items.map((entry) => withoutImageData(entry as unknown as EntryRecord)) as unknown as typeof page.items };
		},
		{ pageSize: PAGE_SIZE },
	);
}

/** A window's value without image data. */
function withoutWindowImages(view: ConversationView): ConversationView {
	const entries = view.entries.map(withoutImageData);
	return entries.every((entry, index) => entry === view.entries[index]) ? view : { ...view, entries };
}

/**
 * The transcript as the projection reads it: the active context (from the newest compaction's first kept entry, every
 * later entry) and the history before it, for display only, both in entry order. The view lists the fork-aware history
 * in entry order with each compaction summary where it was written: after the entries it keeps, where it took effect.
 * The projection shows each summary there, as T3 shows any provider's compaction at the moment it happened; earlier
 * summaries stay in the history the same way.
 */
export function splitTranscript(entries: readonly EntryRecord[]): { active: EntryRecord[]; history: EntryRecord[] } {
	const marker = entries.findLast((entry) => entry.kind === "pi.compaction" && entry.head !== undefined);
	if (marker === undefined) return { active: [...entries], history: [] };
	const firstKept = marker.head!;
	return { active: entries.filter((entry) => entry.id >= firstKept), history: entries.filter((entry) => entry.id < firstKept) };
}

export class ThreadView {
	readonly threadId: string;
	readonly #host: ThreadViewHost;
	#holds = 0;
	#idleTimer: NodeJS.Timeout | undefined;
	#follower: Follower | undefined;
	/** Replaced and settled on every load-state change (a view, a release, a removal): what waiters wait on. */
	#changed = Promise.withResolvers<void>();
	#gone: Error | undefined;
	/** The head's real view has been projected once since the thread was opened. */
	#loaded = false;
	#result: ProjectionResult | undefined;
	#view: ConversationView | undefined;
	/** Display-only transcript above the active context's compaction cut. */
	#history: EntryRecord[] | undefined;
	#compactOutcomes: CompactOutcomes | undefined;
	#rolledBack: RolledBackRun[] = [];
	/** The ordinals this view has given the thread's rows, for as long as it is open: every client of it was sent these. */
	readonly #ordinals: TurnItemOrdinals = { byId: new Map(), high: 0 };
	#conversationId: number | undefined;
	#configuration: Configuration | undefined;
	#catalog: CatalogEntry[] = [];
	#stream: StreamState | undefined;
	/** The projection the stream was last brought to, as projected (the stream's own has `#placed` added). */
	#streamed: OrchestrationV2ThreadProjection | undefined;
	/** Queued runs that have gone since the stream began, kept in it as cancelled (`#withPlaced`). */
	#placed: { readonly run: OrchestrationV2ThreadProjection["runs"][number]; readonly message: OrchestrationV2ThreadProjection["messages"][number] | undefined }[] = [];
	/** The events since `#logFloor`, oldest first: what a resuming subscriber is replayed. */
	#log: ThreadStreamItem[] = [];
	#logFloor = 0;
	#flushTimer: NodeJS.Timeout | undefined;
	readonly #subscribers = new Set<StreamSubscriber>();
	/** Called when the thread is gone (deleted, or unknown to the host); subscriptions end. */
	readonly #enders = new Set<() => void>();

	constructor(threadId: string, host: ThreadViewHost) {
		this.threadId = threadId;
		this.#host = host;
	}

	/** The last projection; `undefined` until the head's view is first projected after an open. */
	get result(): ProjectionResult | undefined {
		return this.#result;
	}
	get loaded(): boolean {
		return this.#loaded;
	}
	get view(): ConversationView | undefined {
		return this.#view;
	}
	get rolledBack(): readonly RolledBackRun[] {
		return this.#rolledBack;
	}
	/** The head conversation (the write target) once its view has loaded. */
	get conversationId(): number | undefined {
		return this.#conversationId;
	}
	get configuration(): Configuration | undefined {
		return this.#configuration;
	}
	/** The catalog entries, each with its input modalities, so the send path knows which models accept images. */
	get catalog(): readonly CatalogEntry[] {
		return this.#catalog;
	}
	/** The stream's state as subscribers were last brought to it, without a flush (a slow subscriber's catch-up). */
	get stream(): StreamState | undefined {
		return this.#stream;
	}

	/** What this view holds, in numbers (`memoryReport`). */
	memory(): ViewMemory {
		const all = [...(this.#history ?? []), ...(this.#view?.entries ?? [])];
		return { threadId: this.threadId, holds: this.#holds, subscribers: this.#subscribers.size, entries: this.#view?.entries.length ?? 0, history: this.#history?.length ?? 0, rolledBack: this.#rolledBack.length, logEvents: this.#log.length, ...entryChars(all) };
	}

	// ---- lifetime ---------------------------------------------------------------------------------------------

	/** Keep the thread open until the returned release; the last release starts the idle timer. */
	hold(): () => void {
		this.#holds++;
		this.#open();
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.#holds--;
			if (this.#holds > 0) return;
			this.#idleTimer = setTimeout(() => {
				if (this.#holds === 0) this.release();
			}, IDLE_MS);
			this.#idleTimer.unref();
		};
	}

	/** The head moved (an undo, a promotion): an open thread follows it. */
	moved(head: number): void {
		if (this.#follower !== undefined && this.#follower.head !== head) void this.#follow(head);
	}

	/**
	 * The head moved to `head`: resolves once this view shows that conversation. Whoever moved it waits here before it
	 * answers, so that the next command is not given the conversation the thread just left.
	 */
	shows(head: number, timeoutMs = 15_000): Promise<number> {
		this.moved(head);
		return this.waitFor(() => (this.#conversationId === head && this.#loaded ? head : undefined), timeoutMs, () => new CommandError(`The thread ${this.threadId} is still loading; send again in a moment.`));
	}

	/** Stop following (idle release, shutdown); the result and transcript are dropped and re-read on the next open.
	 * Keeping `view.entries` and the history here would retain every opened transcript for the life of the process. */
	release(): void {
		const follower = this.#follower;
		this.#follower = undefined;
		if (follower !== undefined) {
			follower.closed = true;
			void follower.watch?.stop().catch(() => {});
		}
		this.#result = undefined;
		this.#history = undefined;
		this.#stream = undefined;
		this.#streamed = undefined;
		this.#placed = [];
		this.#log = [];
		if (this.#flushTimer !== undefined) clearTimeout(this.#flushTimer);
		this.#flushTimer = undefined;
		// Keep the small `docs` for shell metadata; release the entry arrays that dominate memory.
		if (this.#view !== undefined) this.#view = { ...this.#view, entries: [] };
		this.#loaded = false;
		// The head may move while released: a write after the next open waits for the head it then loads.
		this.#conversationId = undefined;
		this.#signal();
		this.#host.unwatched(this.threadId);
	}

	/** The thread no longer exists: release it and end its subscriptions. A subscriber that has the thread open is sent
	 * T3's `thread.deleted` first (`ThreadDeletion.ts`), on which T3's client marks the open thread deleted. */
	forget(error: Error): void {
		this.#gone = error;
		if (this.#idleTimer !== undefined) clearTimeout(this.#idleTimer);
		const thread = this.#stream?.projection.thread;
		if (thread !== undefined) {
			const now = DateTime.makeUnsafe(Date.now());
			const items = [eventItem(this.#host.nextSequence(), { type: "thread.deleted", threadId: thread.id, providerInstanceId: thread.providerInstanceId, occurredAt: now, payload: { ...thread, deletedAt: thread.deletedAt ?? now, titleRegeneration: null, updatedAt: now } })];
			for (const subscriber of this.#subscribers) if (subscriber.pending === undefined) subscriber.update({ kind: "events", items });
		}
		this.release();
		for (const end of this.#enders) end();
		this.#subscribers.clear();
		this.#enders.clear();
		this.#host.log.info("thread forgotten", { threadId: this.threadId, reason: error.message });
	}

	#open(): void {
		if (this.#idleTimer !== undefined) {
			clearTimeout(this.#idleTimer);
			this.#idleTimer = undefined;
		}
		if (this.#follower !== undefined) return;
		this.#follower = { head: undefined, watch: undefined, generation: 0, viewSeq: 0, transcript: undefined, itemsOf: undefined, entries: [], splitOf: undefined, active: [], history: [], agentKey: undefined, compactOutcomes: new Map(), compactOutcomesKey: undefined, closed: false };
		this.#catalog = this.#host.catalog();
		const head = this.#host.head(this.threadId);
		if (head !== undefined) void this.#follow(head);
	}

	// ---- waiting ----------------------------------------------------------------------------------------------

	/** Settle the waiters of the load state and arm a fresh signal. */
	#signal(): void {
		const previous = this.#changed;
		this.#changed = Promise.withResolvers<void>();
		previous.resolve();
	}

	/** Wait until `read` answers, the thread is gone, `signal` aborts, or the time is up. Every new view and every
	 * load-state change wakes it; nothing polls. */
	async waitFor<T>(read: () => T | undefined, timeoutMs: number, onTimeout: () => Error, signal?: AbortSignal): Promise<T> {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			if (this.#gone !== undefined) throw new CommandError(`Unknown thread: ${this.threadId}`);
			if (signal?.aborted === true) throw signal.reason instanceof Error ? signal.reason : new Error("aborted");
			const value = read();
			if (value !== undefined) return value;
			const remaining = deadline - Date.now();
			if (remaining <= 0) throw onTimeout();
			let timer: NodeJS.Timeout | undefined;
			let onAbort: (() => void) | undefined;
			await Promise.race([
				this.#changed.promise,
				new Promise<void>((resolve) => {
					// An unbounded wait arms no timer (Node fires an Infinity timeout at once).
					if (Number.isFinite(remaining)) timer = setTimeout(resolve, remaining);
					onAbort = resolve;
					signal?.addEventListener("abort", onAbort, { once: true });
				}),
			]);
			clearTimeout(timer);
			if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
		}
	}

	/** The projection, once the head's view has loaded. */
	projection(timeoutMs: number): Promise<ProjectionResult> {
		return this.waitFor(() => (this.#loaded ? this.#result : undefined), timeoutMs, () => new CommandError(`Timed out loading thread ${this.threadId}`));
	}

	/**
	 * The head conversation's id, once its view has loaded: a freshly created or just reopened thread follows its head a
	 * few awaits after `hold`, so every write path awaits the real head first — no cold message loss, and no reliance on
	 * an earlier call having warmed the transcript (design.md).
	 */
	head(timeoutMs = 15_000): Promise<number> {
		return this.waitFor(() => this.#conversationId, timeoutMs, () => new CommandError(`The thread ${this.threadId} is still loading; send again in a moment.`));
	}

	// ---- following the head -----------------------------------------------------------------------------------

	/** Point the open thread at `head`: watch that conversation, and project each of its views. */
	async #follow(head: number): Promise<void> {
		const follower = this.#follower;
		if (follower === undefined || follower.closed || follower.head === head) return;
		follower.head = head;
		const generation = ++follower.generation;
		const previous = follower.watch;
		follower.watch = undefined;
		follower.transcript = undefined;
		follower.itemsOf = undefined;
		follower.entries = [];
		follower.splitOf = undefined;
		follower.active = [];
		follower.history = [];
		follower.agentKey = undefined;
		follower.compactOutcomesKey = undefined;
		await previous?.stop().catch(() => {});
		const current = (): boolean => this.#follower === follower && !follower.closed && follower.generation === generation;
		try {
			const conversation = await this.#host.harness.conversation(head as ConversationId, BACKGROUND_CONTEXT);
			if (!current()) return;
			const rolledBack = await this.#readRolledBack(head);
			if (!current()) return;
			this.#rolledBack = rolledBack;
			if (conversation === undefined) {
				await this.#setView(head, EMPTY_VIEW, undefined, current);
				return;
			}
			const watch = (await conversation.watch(BACKGROUND_CONTEXT, LIVE_WINDOW)) as unknown as WatchHandle<ConversationView>;
			if (!current()) {
				await watch.stop().catch(() => {});
				return;
			}
			follower.watch = watch;
			follower.transcript = transcriptOf(conversation);
			// One value at a time, in order: filling the transcript in waits on reads, and a later value must not be
			// overtaken by an earlier one still reading. A value that fails is logged and the line goes on: a rejected line
			// would skip every later value (and end the watch), leaving the thread frozen as it was; the next value is
			// projected from the whole view again.
			let line = Promise.resolve();
			const take = (value: ConversationView): Promise<void> =>
				(line = line
					.then(async () => {
						if (!current()) return;
						const view = await this.#whole(follower, value, current);
						if (view !== undefined) await this.#setView(head, view, conversation, current);
					})
					.catch((error: unknown) => this.#host.log.warn("could not project a thread's view", { threadId: this.threadId, head, error: messageOf(error) })));
			watch.start(async (call) => {
				if (call.kind === "value") await take(call.value);
			});
			await take(watch.value);
		} catch (error) {
			this.#host.log.warn("could not follow a thread's head", { threadId: this.threadId, head, error: messageOf(error) });
		}
	}

	/**
	 * The runs `head`'s undos rolled back: every run of the heads they left (`undoneHeads`) as it was there, marked rolled
	 * back. The projection drops the ones `head` still has, so the undo record is all that is stored (design.md, Invariants).
	 */
	async #readRolledBack(head: number): Promise<RolledBackRun[]> {
		const chain = undoneHeads(this.#host.undos(this.threadId), head);
		const runs = new Map<string, RolledBackRun>();
		for (const from of chain.reverse()) {
			const conversation = await this.#host.harness.conversation(from as ConversationId, BACKGROUND_CONTEXT).catch(() => undefined);
			if (conversation === undefined) continue;
			// Projected as the live view projects a head (`#setView`): its whole transcript, split at its last compaction, so
			// a run keeps the id and ordinal the client already has. Its active context alone would start at the summary
			// and turn the kept tail into a run of its own.
			const { active, history } = splitTranscript(await wholeTranscript(conversation));
			const view = { conversation: {}, entries: active, docs: {} } as unknown as ConversationView;
			// Without what is shown only (`ShownExchange`): that stands in the head's own runs, not in the ones it left.
			const { shown: _shown, approvals: _approvals, ...meta } = this.#host.meta(this.threadId, this);
			const { projection } = projectThread(meta, view, { rolledBack: [], history });
			for (const run of rolledBackRuns(projection)) if (!runs.has(run.run.id)) runs.set(run.run.id, run);
		}
		return [...runs.values()];
	}

	/**
	 * A value of the watch with the whole transcript as its entries: its window joins the transcript, and what the
	 * transcript lacks (its start, on open; a gap, after a stall) is read. `undefined` once the head moved on.
	 */
	async #whole(follower: Follower, value: ConversationView, current: () => boolean): Promise<ConversationView | undefined> {
		const transcript = follower.transcript!;
		let view: TranscriptView = transcript.merge(withoutWindowImages(value) as never);
		for (;;) {
			const missing = view.items.find((item) => item.kind !== "entry");
			if (missing === undefined) break;
			view = missing.kind === "earlier" ? await transcript.loadEarlier(BACKGROUND_CONTEXT) : await transcript.fillGap(missing, BACKGROUND_CONTEXT);
			if (!current()) return undefined;
		}
		if (view.items !== follower.itemsOf) {
			follower.itemsOf = view.items;
			follower.entries = view.items.map((item) => (item as { entry: EntryRecord }).entry);
		}
		return { ...value, entries: follower.entries };
	}

	/** The data of an image this view shows without it, read from the head's transcript as stored. */
	async imageData(at: ImageAt): Promise<string | undefined> {
		const head = this.#conversationId;
		const conversation = head === undefined ? undefined : await this.#host.harness.conversation(head as ConversationId, BACKGROUND_CONTEXT);
		if (conversation === undefined) return undefined;
		const page = await conversation.entries({ minEntryId: at.entryId as never, maxEntryId: at.entryId as never }, 1, undefined, BACKGROUND_CONTEXT);
		return imageDataOf(page.items[0] as unknown as EntryRecord | undefined, at);
	}

	/** One view of the head: the history above its compaction cut (loaded once per cut), its configuration (re-read only
	 * when its `pi.agent` document changes), then the projection. A newer view started meanwhile wins. */
	async #setView(head: number, view: ConversationView, conversation: Conversation | undefined, current: () => boolean): Promise<void> {
		const follower = this.#follower!;
		const seq = ++follower.viewSeq;
		const latest = (): boolean => current() && follower.viewSeq === seq;
		// The split is redone only when the entries changed: a token of a streamed answer changes `pi.live`, not them.
		if (view.entries !== follower.splitOf) {
			const { active, history } = splitTranscript(view.entries as unknown as EntryRecord[]);
			follower.splitOf = view.entries;
			follower.active = active;
			follower.history = history;
		}
		view = { ...view, entries: follower.active } as ConversationView;
		const agentKey = JSON.stringify(view.docs["pi.agent"] ?? null);
		if (agentKey !== follower.agentKey) {
			const agent = conversation === undefined ? undefined : await conversation.agent(BACKGROUND_CONTEXT).catch(() => undefined);
			if (!latest()) return;
			follower.agentKey = agentKey;
			this.#configuration = {
				model: agent?.model === undefined ? null : { provider: agent.model.provider, modelId: agent.model.modelId },
				thinkingLevel: agent?.thinkingLevel ?? "off",
			};
		}
		// Awaited only when there is something to read: a view is otherwise taken in the turn it arrives.
		const reading = this.#readCompactOutcomes(follower, head, view, latest);
		if (reading !== undefined) {
			await reading;
			if (!latest()) return;
		}
		this.#view = view;
		this.#history = follower.history;
		this.#compactOutcomes = follower.compactOutcomes;
		this.#conversationId = head;
		this.recompute();
	}

	/**
	 * How the head's `/compact`s that are not known yet ended (`CompactOutcomes`): each is the first manual compaction
	 * task of the head after its command (task and entry ids share one sequence) and before the next command. Read when a
	 * command is unknown and the head's compactions changed since the last look; a task that has not ended stays unknown.
	 */
	#readCompactOutcomes(follower: Follower, head: number, view: ConversationView, latest: () => boolean): Promise<void> | undefined {
		const commands = [...follower.history, ...follower.active].filter(isCompactCommandEntry).map((entry) => entry.id as number);
		const unknown = commands.filter((entryId) => !follower.compactOutcomes.has(entryId));
		if (unknown.length === 0) return undefined;
		const live = view.docs["pi.live"];
		const key = JSON.stringify([unknown, (live?.compactions ?? []).map((compaction) => compaction.taskId), live?.compactionFailure?.taskId ?? null]);
		if (key === follower.compactOutcomesKey) return undefined;
		return this.#lookUpCompactOutcomes(follower, head, live, commands, unknown, key, latest);
	}

	async #lookUpCompactOutcomes(follower: Follower, head: number, live: ConversationView["docs"]["pi.live"], commands: readonly number[], unknown: readonly number[], key: string, latest: () => boolean): Promise<void> {
		const since = Math.min(...unknown);
		let tasks: CompactionTaskRecord[];
		try {
			// The Harness reads tasks one by one; a scan is a transaction's (one that writes nothing), newest first, down to
			// the oldest command that is not known.
			tasks = await this.#host.harness.commit(async (tx) => {
				const found: CompactionTaskRecord[] = [];
				let cursor: Cursor | undefined;
				do {
					const page = await tx.scanTasks({ conversationId: head as ConversationId, kind: "pi.compaction", order: "descending" }, 50, cursor);
					found.push(...page.items.filter((task) => (task.id as number) > since));
					cursor = page.items.some((task) => (task.id as number) <= since) ? undefined : page.next;
				} while (cursor !== undefined);
				return found;
			}, BACKGROUND_CONTEXT);
		} catch (error) {
			this.#host.log.warn("could not read how a thread's compactions ended", { threadId: this.threadId, head, error: messageOf(error) });
			return;
		}
		if (!latest()) return;
		follower.compactOutcomesKey = key;
		const manual = tasks.filter((task) => (task.input as { reason?: unknown } | null)?.reason === "manual").sort((a, b) => (a.id as number) - (b.id as number));
		for (const entryId of unknown) {
			const next = commands.find((other) => other > entryId) ?? Number.POSITIVE_INFINITY;
			const task = manual.find((candidate) => (candidate.id as number) > entryId && (candidate.id as number) < next);
			if (task === undefined || task.state.status !== "terminal") continue;
			follower.compactOutcomes.set(entryId, compactOutcome(task, live?.compactionFailure));
		}
	}

	/** The head's configuration was just written: show it now, and re-read it on the next view. */
	configured(configuration: Configuration): void {
		this.#configuration = configuration;
		if (this.#follower !== undefined) this.#follower.agentKey = undefined;
		this.recompute();
	}

	// ---- projection and stream --------------------------------------------------------------------------------

	/** Project the current view (the thread's metadata may have changed too), and schedule a flush for subscribers.
	 * Only the head's own view: a released one keeps its documents and none of its entries (`release`), and projected,
	 * it would show a thread that never ran. Its shell is made from the thread's record until it is opened again. */
	recompute(): void {
		if (this.#view === undefined || this.#conversationId === undefined) return;
		const wasRunning = this.#result?.shell.status === "running";
		const loaded = !this.#loaded;
		if (loaded) this.#loaded = true;
		this.#result = projectThread(this.#host.meta(this.threadId, this), this.#view, { rolledBack: this.#rolledBack, history: this.#history, ordinals: this.#ordinals, ...(this.#compactOutcomes === undefined ? {} : { compactOutcomes: this.#compactOutcomes }) });
		this.#host.projected(this, { loaded, settled: wasRunning && this.#result.shell.status !== "running" });
		// A change of what is kept in memory only (an answered command, an approval card) wakes a wait as a new view does.
		this.#signal();
		if (this.#subscribers.size === 0 || this.#flushTimer !== undefined) return;
		this.#flushTimer = setTimeout(() => {
			this.#flushTimer = undefined;
			this.flush();
		}, FLUSH_MS);
	}

	/** The history above the compaction cut, and the view's entries: the whole transcript this view shows. */
	get transcript(): readonly EntryRecord[] {
		return [...(this.#history ?? []), ...(this.#view?.entries ?? [])];
	}

	/**
	 * Bring the stream to the current projection: the records that changed since the last flush go out as events (a
	 * change no event can express, as a snapshot), the events are kept for a resume, and a subscriber still waiting for
	 * its first update gets it. Answers the stream's state.
	 */
	flush(): StreamState | undefined {
		if (this.#flushTimer !== undefined) {
			clearTimeout(this.#flushTimer);
			this.#flushTimer = undefined;
		}
		const projected = this.#loaded ? this.#result?.projection : undefined;
		if (projected === undefined) return this.#stream;
		const live = [...this.#subscribers].filter((subscriber) => subscriber.pending === undefined);
		if (this.#stream === undefined) {
			this.#restartStream(projected);
		} else if (this.#streamed !== projected) {
			const next = this.#withPlaced(this.#stream.projection, projected);
			this.#streamed = projected;
			const diff = diffProjection(this.#stream.projection, next);
			if ("snapshot" in diff) {
				this.#host.log.info("thread stream sent a snapshot", { threadId: this.threadId, reason: diff.snapshot });
				const stream = this.#restartStream(projected);
				for (const subscriber of live) subscriber.update({ kind: "snapshot", ...stream });
			} else if (diff.events.length === 0) {
				this.#stream = { sequence: this.#stream.sequence, projection: next };
			} else {
				const items = diff.events.map((event) => eventItem(this.#host.nextSequence(), event));
				this.#log.push(...items);
				if (this.#log.length > MAX_LOG_EVENTS) {
					const dropped = this.#log.splice(0, this.#log.length - MAX_LOG_EVENTS);
					this.#logFloor = (dropped.at(-1) as { sequence: number }).sequence;
				}
				this.#stream = { sequence: (items.at(-1) as { sequence: number }).sequence, projection: next };
				for (const subscriber of live) subscriber.update({ kind: "events", items });
			}
		}
		for (const subscriber of this.#subscribers) if (subscriber.pending !== undefined) this.#serve(subscriber);
		return this.#stream;
	}

	/** Start the stream over at `projection`: a new sequence, an empty log. */
	#restartStream(projection: OrchestrationV2ThreadProjection): StreamState {
		const sequence = this.#host.nextSequence();
		this.#placed = [];
		this.#streamed = projection;
		this.#stream = { sequence, projection };
		this.#log = [];
		this.#logFloor = sequence;
		return this.#stream;
	}

	/**
	 * The projection as the stream sends it: with the queued runs that have gone since the stream began, cancelled. A
	 * queued message that is placed (a steer into its run, a follow-up as a run of its own) or removed is a run that is
	 * no longer there, which no event of T3's can say; T3's own server keeps such a run, cancelled, and its client
	 * leaves a cancelled run out of the queue. So the stream keeps it too, instead of sending the thread whole. The
	 * bridge's own readers get the projection without them.
	 */
	#withPlaced(previous: OrchestrationV2ThreadProjection, projected: OrchestrationV2ThreadProjection): OrchestrationV2ThreadProjection {
		const runs = new Set(projected.runs.map((run) => run.id));
		const now = DateTime.makeUnsafe(Date.now());
		for (const run of previous.runs) {
			if (run.status !== "queued" || runs.has(run.id)) continue;
			// As T3 cancels a queued run: out of the queue, and ended now. The end time lets the client's latest-run pick
			// (`latestUnheldRun`, 0.1.11) pass over it when the run it was placed in outlived it.
			this.#placed.push({ run: { ...run, status: "cancelled", queuePosition: null, completedAt: now }, message: previous.messages.find((message) => message.id === run.userMessageId) });
		}
		if (this.#placed.length === 0) return projected;
		// A placed message is in the thread under its own id; one that was removed is kept with its run.
		const messages = new Set(projected.messages.map((message) => message.id));
		return {
			...projected,
			runs: [...projected.runs, ...this.#placed.map((placed) => placed.run)],
			messages: [...projected.messages, ...this.#placed.flatMap((placed) => (placed.message === undefined || messages.has(placed.message.id) ? [] : [placed.message]))],
		};
	}

	/** A subscriber's first update: the events after the sequence it resumes from, when the log still holds them and
	 * T3's replay bounds allow it; otherwise the current projection. */
	#serve(subscriber: StreamSubscriber): void {
		const stream = this.#stream;
		if (stream === undefined) return;
		const after = subscriber.pending?.afterSequence ?? null;
		subscriber.pending = undefined;
		if (after !== null && after >= this.#logFloor && after <= stream.sequence) {
			const replay = this.#log.filter((item) => (item as { sequence: number }).sequence > after);
			const plan = decideThreadResume({ afterSequence: after, highWater: stream.sequence, replayEventCount: replay.length, replayEncodedBytes: JSON.stringify(replay).length });
			if (plan.mode === "replay") {
				subscriber.update({ kind: "events", items: replay });
				return;
			}
		}
		subscriber.update({ kind: "snapshot", sequence: stream.sequence, projection: stream.projection });
	}

	/**
	 * Subscribe to the stream: first the events after `afterSequence` when they can be replayed, else the current
	 * projection; then every flush's events (or a snapshot, when no event can express a change). The first update
	 * arrives once the transcript loads. The thread stays open while subscribed.
	 */
	subscribe(afterSequence: number | undefined, update: (update: StreamUpdate) => void, onEnd: () => void): () => void {
		const release = this.hold();
		const subscriber: StreamSubscriber = { update, pending: { afterSequence: afterSequence ?? null } };
		this.#subscribers.add(subscriber);
		this.#enders.add(onEnd);
		if (this.#loaded) this.flush();
		return () => {
			this.#subscribers.delete(subscriber);
			this.#enders.delete(onEnd);
			release();
			if (this.#subscribers.size === 0) this.#host.unwatched(this.threadId);
		};
	}
}

type CompactionTaskRecord = TaskRecord<JsonValue, JsonValue, JsonValue>;

/**
 * How a `/compact`'s task ended. One the host gave up at a provider's stated wait completed without a summary and
 * left its reason as pi's `compactionFailure` (pi-durable-claw's compaction hook): that is a failure too.
 */
function compactOutcome(task: CompactionTaskRecord, failure: CompactionFailure | undefined): CompactOutcome {
	const outcome = (task.state as { outcome?: { status: string; error?: { message?: string }; reason?: string } }).outcome;
	const endedAt = task.endedAt === undefined ? {} : { endedAt: task.endedAt };
	if (outcome?.status === "aborted") return { status: "aborted", ...endedAt };
	if (outcome?.status === "completed") {
		return failure !== undefined && (failure.taskId as number) === (task.id as number) ? { status: "failed", error: failure.error, ...endedAt } : { status: "completed", ...endedAt };
	}
	return { status: "failed", error: outcome?.error?.message ?? outcome?.reason ?? "The compaction failed.", ...endedAt };
}
