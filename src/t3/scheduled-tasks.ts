// T3's scheduled tasks (apps/server/src/scheduledTasks/ScheduledTaskService.ts + scheduling/Scheduler.ts), replicated
// for the interval, fixed-time, one-time and webhook triggers (a webhook's own state is `task-webhooks.ts`). The tasks live in one
// document in the Harness's storage (`pi-durable-t3.scheduled-tasks`), beside the threads they bind to, as T3 keeps them
// in its database. A run is recorded when it is dispatched — a new thread with the prompt as its first message, or the
// prompt queued on the task's thread — and then followed to its end, which can fail the task or use up a one-time one.
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { defineDoc, type Harness } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import { type OrchestrationV2ThreadProjection, ProjectId, ScheduledTask, ScheduledTaskError, type ScheduledTaskId, type ScheduledTaskThreadMode, type ScheduledTaskUpsertInput, scheduledTaskThreadMode } from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import type { Bridge } from "./bridge.ts";
import type { MessageOrigin } from "./message-origin.ts";
import type { Provenance } from "../threads.ts";
import type { Logger } from "./logging.ts";
import { currentFixedTimeSlot, isMissedFixedTimeRun, isSameSchedule, nextScheduledRunAt } from "./schedule.ts";
import { TaskWebhooks, type WebhookTriggerRequest, type WebhookTriggerResult } from "./task-webhooks.ts";

type Task = typeof ScheduledTask.Type;

export const SECRET_REF_UNSUPPORTED = "secretRef is not supported by pi-durable-t3: its request_secret saves a secret under a name, not as a one-use reference. Pass the signing secret as `secret`.";
export const FULL_ACCESS_ONLY = "pi runs tools without approvals; full-access is the only mode.";
export const NO_PLAN_MODE = "Plan mode is not supported by pi-durable-t3.";
export const WORKTREES_UNSUPPORTED = 'Worktrees are not supported by pi-durable-t3: choose "Use the project checkout" as the workspace.';
export const FRESH_SESSION_UNSUPPORTED = "A fresh session each run is not supported by pi-durable-t3: a thread keeps its context. Choose a new thread each run, or one thread that continues.";
export const INTERRUPTED_BY_RESTART = "Run was interrupted by a server restart.";
export const MISSED_RUN = "Missed a scheduled run because the server was not running at that time.";
export const HELD_OCCURRENCE = "A previous occurrence is held in the thread queue. Resume or remove it to run this task again.";
/** T3's words for a run that did not complete and left no provider failure to quote (`UNSUCCESSFUL_RUN_ERRORS`). */
const UNSUCCESSFUL_RUN_ERRORS = {
	failed: "The run failed.",
	interrupted: "The run was stopped.",
	cancelled: "The run was cancelled.",
	rolled_back: "The run was rolled back.",
} as const;
/** T3's Scheduler cadence. */
const POLL_INTERVAL_MS = 5_000;
/** T3's `RUN_OUTCOME_WAIT_MS`: how long a dispatched run is followed to its end. */
const RUN_OUTCOME_WAIT_MS = 24 * 60 * 60 * 1_000;
/** T3's `GATE_TIMEOUT`: seconds a scheduled task's gate script may run. */
const GATE_TIMEOUT_SECONDS = 60;

/** How a dispatched run ended, and the message of its provider's failure when it left one. */
/** `steered`: the message joined another run as a steer, so its own run has nothing to record. */
export type ScheduledRunOutcome = { readonly status: "completed" | "steered" | keyof typeof UNSUCCESSFUL_RUN_ERRORS; readonly error: string | null };

/** The two dispatch paths a run takes (T3's `threadLaunch.launch` and `threadManagement.sendToThread(mode: "queue")`). */
export interface ScheduledTaskDispatch {
	/** Resolves with the new thread's id (a test's dispatch may resolve with nothing). */
	launch(input: { commandId: string; messageId: string; projectId: string; title: string; text: string; modelSelection: Task["modelSelection"]; provenance: Provenance; origin?: MessageOrigin }): Promise<string | void>;
	/** T3 passes no model to a bound run: it follows the thread's current selection (ScheduledTaskService). `mode`
	 * `auto` steers a running turn when one exists, else starts a turn (`ScheduledTaskService`'s `sendMode`). */
	queue(input: { commandId: string; messageId: string; projectId: string; threadId: string; text: string; provenance: Provenance; mode?: Task["sendMode"]; origin?: MessageOrigin }): Promise<void>;
	/** T3's `checkGate` project folder (a thread's worktree, else the project root). */
	projectRoot(projectId: string): string | undefined;
	/** A thread's own worktree folder, when it has one (a Scratch thread's folder). */
	threadCwd(threadId: string): string | undefined;
	/** T3's gate script: `/bin/sh -c script` in `cwd`, 60 s; passed on exit 0, skipped on another exit, else the error. */
	runGate(script: string, cwd: string): Promise<"passed" | "skipped" | string>;
	/** T3's `ManagedProjectFolders.isScratchProject`. */
	isScratchProject(projectId: string): boolean;
	/** A live thread's project and whether it is archived (T3's `threadManagement.getThreadShell`); none when it is gone. */
	thread(threadId: string): Promise<{ projectId: string; archived: boolean } | undefined>;
	/** T3's `queuedOccurrence`: whether a message of this task still waits in the thread's queue (`"queued"`), in a queue
	 * that is held (`"held"`), or not at all (`null`). */
	queuedOccurrence(taskId: string, threadId: string): Promise<"queued" | "held" | null>;
	/** T3's `waitForThread` on the run that carries `messageId`: how it ended, `null` when there is nothing to record (the
	 * thread is gone, no run carries the message, `signal` aborted, or the message moved into another run), or `undefined`
	 * when it did not end within `timeoutMs`. */
	runOutcome(threadId: string, messageId: string, timeoutMs: number, signal: AbortSignal): Promise<ScheduledRunOutcome | null | undefined>;
	/** Whether a run's dispatch was accepted: a thread holds one of `messageIds`, its bound `threadId`, or for a launch one
	 * the project made at or after `since` (T3 reads the dispatch's command receipt). */
	dispatched(run: { projectId: string; threadId: string | null; since: number; messageIds: readonly string[] }): Promise<boolean>;
	/** T3's `ThreadLaunchService.isNonGitProject`: the project's folder is known and is not in a Git repository. */
	isNonGitProject(projectId: string): Promise<boolean>;
	/** The model a selection names when the catalog does not have it, which a launch refuses (`Bridge.missingModel`). */
	missingModel(selection: Task["modelSelection"]): string | undefined;
	/** Whether the catalog lists any model of the provider a `provider/model` slug names (`Bridge.providerListed`). */
	providerListed(model: string): boolean;
	/** The model new threads in the project start on: the project's own default, else the environment's; null without
	 * either (T3's `resolveProjectSettings`). */
	projectDefaultModel(projectId: string): Task["modelSelection"] | null;
}

/**
 * T3's `resolveThreadMode`: clients that predate thread modes send none, and may send a thread loaded before the first
 * run bound one. An edit keeps the stored mode; binding a thread to a new-thread task continues it.
 */
function resolveThreadMode(input: Pick<ScheduledTaskUpsertInput, "threadId" | "threadMode">, existing: Pick<Task, "threadId" | "threadMode"> | undefined): ScheduledTaskThreadMode {
	if (input.threadMode !== undefined) return input.threadMode;
	const stored = existing === undefined ? "new_thread" : scheduledTaskThreadMode(existing);
	return stored === "new_thread" && input.threadId != null ? "continue" : stored;
}

const decodeTask = Schema.decodeUnknownSync(ScheduledTask);
const encodeTask = Schema.encodeSync(ScheduledTask);

/** The dispatched run a task still follows to its end (T3 0.1.14's `pending_outcome_thread_id` and `_message_id`). */
const PendingOutcome = Schema.Struct({ threadId: Schema.String, messageId: Schema.String });
type PendingOutcome = typeof PendingOutcome.Type;
const decodePendingOutcome = Schema.decodeUnknownSync(PendingOutcome);

/** Every task, encoded with T3's schema, with the run it still follows (`pendingOutcome`, absent when none). One
 * document: a host has few tasks. */
const ScheduledTasksDoc = defineDoc<{ tasks: JsonValue[] }>({
	kind: "pi-durable-t3.scheduled-tasks",
	version: 1,
	scope: "session",
	initial: () => ({ tasks: [] }),
	checkpointWhen: () => true,
});

/** T3's `LEGACY_DELIVERY_OUTCOMES`: the outcomes a client from before `acceptAnyOutcome` decodes. Such a client decodes
 * a closed list and fails on the whole answer, so the others are sent only to a client that asks for them. */
const LEGACY_DELIVERY_OUTCOMES: ReadonlySet<string> = new Set(["accepted", "dispatch_failed", "rejected_signature", "disabled", "rate_limited", "expired"]);

function taskError(message: string, taskId?: string, cause?: unknown): ScheduledTaskError {
	return new ScheduledTaskError({
		message,
		...(taskId === undefined ? {} : { taskId: taskId as Task["id"] }),
		...(cause === undefined ? {} : { cause }),
	});
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message || String(error) : String(error);
}

function nextRunAt(task: Pick<Task, "enabled" | "schedule">, from: Date): string | null {
	if (!task.enabled) return null;
	const next = nextScheduledRunAt(task.schedule, from);
	return next !== null && Number.isFinite(next.getTime()) ? next.toISOString() : null;
}

/** T3's `nextRunAfterRun`: the next run after a run that started at `lastRunAt`. A one-time task counts from that start, so
 * a manual run that began before its time does not use it up. Since 0.1.14 the others never count from before it: "a wall
 * clock that steps back mid-run (WSL2 does) would otherwise hand out the slot that just fired again". */
function nextRunAfterRun(task: Pick<Task, "enabled" | "schedule" | "lastRunAt">, now: Date): string | null {
	const startedAt = task.lastRunAt === null ? Number.NaN : Date.parse(task.lastRunAt);
	if (!Number.isFinite(startedAt)) return nextRunAt(task, now);
	return nextRunAt(task, task.schedule.type === "once" ? new Date(startedAt) : new Date(Math.max(startedAt, now.getTime())));
}

/** T3's `requireFutureOnce`: an enabled one-time task whose time has passed would never run, so saving it is refused. */
function requireFutureOnce(task: Pick<Task, "enabled" | "schedule">, now: Date, taskId: string): void {
	if (task.enabled && task.schedule.type === "once" && nextRunAt(task, now) === null) throw taskError("The run time has passed. Pick a time in the future.", taskId);
}

export class ScheduledTasks {
	readonly #harness: Harness;
	readonly #tasks = new Map<string, Task>();
	readonly #listeners = new Set<() => void>();
	readonly #activeRuns = new Set<string>();
	/** The runs being followed to their end (T3's `recordRunOutcome` fibers), and what stops them. */
	readonly #following = new Set<Promise<void>>();
	/** The run each task follows, stored with the task (`#write`), so a start follows it again, as T3 0.1.14 does. */
	readonly #pendingOutcomes = new Map<string, PendingOutcome>();
	readonly #stopFollowing = new AbortController();
	readonly #dispatch: ScheduledTaskDispatch;
	readonly #now: () => Date;
	readonly #log: Logger | undefined;
	#timer: ReturnType<typeof setInterval> | undefined;
	#tick: Promise<void> | undefined;
	#loading: Promise<void> | undefined;
	/** Set once loaded, so a call after that runs to its first write without yielding. */
	#ready = false;

	/** The webhook tasks' URLs, secrets and deliveries. */
	readonly #webhooks: TaskWebhooks;

	/** `webhookOrigin`: where a webhook's sender reaches this host (`https://host`), for the URL a task shows. */
	constructor(options: { harness: Harness; dispatch: ScheduledTaskDispatch; now?: () => Date; log?: Logger; webhookOrigin?: () => string | undefined }) {
		this.#harness = options.harness;
		this.#dispatch = options.dispatch;
		this.#now = options.now ?? (() => new Date());
		this.#log = options.log;
		this.#webhooks = new TaskWebhooks({ harness: options.harness, now: this.#now, log: options.log, origin: options.webhookOrigin });
	}

	/** Read the tasks, once, strictly: a task this version cannot decode stops the host (design.md). A task left
	 * `running` by a crash is recorded failed and rescheduled (T3's startup recovery); an unbound one whose model its
	 * provider no longer lists is given the project's default model, as its runs would be. */
	load(): Promise<void> {
		this.#loading ??= (async () => {
			const stored = await this.#harness.snapshot(ScheduledTasksDoc, BACKGROUND_CONTEXT);
			for (const entry of stored?.tasks ?? []) {
				let task: Task;
				let pending: PendingOutcome | undefined;
				try {
					task = decodeTask(entry);
					const stored = (entry as { pendingOutcome?: unknown }).pendingOutcome;
					pending = stored === undefined ? undefined : decodePendingOutcome(stored);
				} catch (error) {
					throw new Error(`Cannot read the scheduled tasks: ${errorMessage(error)}`, { cause: error });
				}
				this.#tasks.set(task.id, task);
				if (pending !== undefined) this.#pendingOutcomes.set(task.id, pending);
			}
			await this.#webhooks.load([...this.#tasks.values()].filter((task) => task.schedule.type === "webhook").map((task) => task.id));
			const now = this.#now();
			for (const task of [...this.#tasks.values()]) {
				if (task.lastRunStatus !== "running") continue;
				// T3 0.1.14: "A slot still on time that came after the interrupted run started was never sent."
				const slot = task.enabled ? currentFixedTimeSlot(task.schedule, now) : null;
				const next = slot !== null && task.lastRunAt !== null && Date.parse(task.lastRunAt) < slot.getTime() ? slot.toISOString() : nextRunAfterRun(task, now);
				// T3 0.1.14: "A one-time run counts from its start, so an interrupted one has no next run. Its dispatch is
				// committed with an accepted receipt; without one, run it again." Here a dispatch is accepted once a thread holds
				// the run's message; one that cannot be read counts as accepted, as T3's failed read does.
				const startedAt = task.lastRunAt === null ? Number.NaN : Date.parse(task.lastRunAt);
				const runAt = next === null && task.enabled && task.schedule.type === "once" && Number.isFinite(startedAt) ? task.schedule.runAt : undefined;
				const retry =
					runAt !== undefined &&
					!(await this.#dispatch
						.dispatched({ projectId: task.projectId, threadId: task.threadId, since: startedAt, messageIds: ["scheduled", "manual"].map((trigger) => `scheduled-task-message:${task.id}:${startedAt}:${trigger}`) })
						.catch((error: unknown) => {
							// Then the run counts as sent, and the log says why it was not run again.
							this.#log?.warn("could not tell whether an interrupted one-time run was sent: it is not run again", { taskId: task.id, error: errorMessage(error) });
							return true;
						}));
				await this.#write({ ...task, lastRunStatus: "failed", lastRunError: INTERRUPTED_BY_RESTART, nextRunAt: retry ? new Date(runAt).toISOString() : next, updatedAt: now.toISOString(), runCount: task.runCount + (retry ? 0 : 1) });
			}
			// A task whose model was taken out of the catalog while the host was off is given the project's default model
			// for good (`#fallbackModel`), as its runs would be, when its provider still lists other models. A provider that
			// lists none may only not have loaded, so its tasks keep their model, and their runs use the default until it is
			// back. A bound task's runs follow its thread's model, so its own is left alone, as is one in a project with no
			// default: its runs fail and say why.
			for (const task of [...this.#tasks.values()]) {
				if (task.threadId !== null || !this.#dispatch.providerListed(task.modelSelection.model)) continue;
				const fallback = this.#fallbackModel(task);
				if (fallback === undefined) continue;
				await this.#write({ ...task, modelSelection: fallback, updatedAt: now.toISOString() });
				this.#log?.warn("scheduled task's model is not in the catalog: the task now has the project's default model", { taskId: task.id, model: task.modelSelection.model, fallback: fallback.model });
			}
			// T3 0.1.14: "Resume outcome watches for turns a restart left unfinished."
			for (const [taskId, pending] of this.#pendingOutcomes) {
				const task = this.#tasks.get(taskId);
				if (task?.lastRunAt != null) this.#followRun(taskId, task.lastRunAt, pending.threadId, pending.messageId);
			}
			this.#ready = true;
		})();
		return this.#loading;
	}

	// ---- the poll loop ----------------------------------------------------------------------------------------

	/** One loop at T3's 5 s cadence, first tick now. Unref'd: it never keeps the process alive. */
	start(): void {
		if (this.#timer !== undefined) return;
		this.#timer = setInterval(() => void this.tick(), POLL_INTERVAL_MS);
		this.#timer.unref();
		void this.tick();
	}

	/** Stops the loop and the runs being followed, and waits for a tick in flight. */
	async stop(): Promise<void> {
		if (this.#timer !== undefined) clearInterval(this.#timer);
		this.#timer = undefined;
		this.#stopFollowing.abort();
		await this.#tick;
		await Promise.all(this.#following);
	}

	/** One poll; a poll still running makes this a no-op (T3's one-permit scheduler). */
	tick(): Promise<void> {
		if (this.#tick !== undefined) return this.#tick;
		this.#tick = this.#runDueTasks()
			.catch((error) => this.#log?.warn("scheduled tasks poll failed", { error: errorMessage(error) }))
			.finally(() => {
				this.#tick = undefined;
			});
		return this.#tick;
	}

	async #runDueTasks(): Promise<void> {
		if (!this.#ready) await this.load();
		const now = this.#now();
		const due = [...this.#tasks.values()]
			.filter((task) => task.enabled && task.nextRunAt !== null && task.lastRunStatus !== "running" && Date.parse(task.nextRunAt) <= now.getTime())
			.sort((a, b) => Date.parse(a.nextRunAt!) - Date.parse(b.nextRunAt!) || a.id.localeCompare(b.id));
		for (const task of due) {
			try {
				// T3 0.1.14: "A missed slot does not skip a later one the server is back in time for."
				const slot = isMissedFixedTimeRun(task.schedule, new Date(task.nextRunAt!), now) ? currentFixedTimeSlot(task.schedule, now) : new Date(task.nextRunAt!);
				if (slot === null) await this.#reschedule(task, now, "missed", MISSED_RUN);
				else await this.#runTask(task, "scheduled", undefined, slot);
			} catch (error) {
				this.#log?.warn("scheduled task run failed", { taskId: task.id, error: errorMessage(error) });
			}
		}
		// A webhook's coalescing windows that have closed.
		await this.#webhooks.runDue((taskId) => this.#tasks.get(taskId), (task, deliveryId, prompt) => this.#runWebhook(task, deliveryId, prompt));
	}

	/** One webhook delivery's run: after any run of the task that is under way (T3 runs a task's deliveries one at a time). */
	async #runWebhook(task: Task, deliveryId: string, prompt: string): Promise<void> {
		while (this.#activeRuns.has(task.id)) await new Promise((resolve) => setTimeout(resolve, 25));
		const ran = await this.#runTask(task, "webhook", { deliveryId, prompt });
		if (ran.task.lastRunStatus === "failed" && ran.task.lastRunError !== null) throw new Error(ran.task.lastRunError);
	}

	/** A request to a task's webhook URL (T3's `triggerWebhook`): the route answers what this returns. */
	async triggerWebhook(request: WebhookTriggerRequest): Promise<WebhookTriggerResult> {
		if (!this.#ready) await this.load();
		return this.#webhooks.trigger(this.#tasks.get(request.hookId), request, (task, deliveryId, prompt) => this.#runWebhook(task, deliveryId, prompt));
	}

	/** T3's `rotateWebhookToken`. */
	async rotateWebhookToken(input: { id: string }): Promise<{ task: Task }> {
		if (!this.#ready) await this.load();
		const task = this.#load(input.id);
		if (task.schedule.type !== "webhook") throw taskError("Only webhook tasks have a URL token.", input.id);
		try {
			await this.#webhooks.rotate(task.id);
		} catch (cause) {
			throw taskError("Could not rotate webhook token.", input.id, cause);
		}
		const updated = { ...task, updatedAt: this.#now().toISOString() };
		await this.#write(updated);
		return { task: this.#shown(updated) };
	}

	/** T3's `listWebhookDeliveries` and `getWebhookDelivery`: the task's last deliveries, newest first, and one in full.
	 * Without `acceptAnyOutcome` a delivery whose outcome an older client cannot decode is left out, as T3 leaves it. */
	listWebhookDeliveries(input: { id: string; acceptAnyOutcome?: boolean | undefined }): { deliveries: ReturnType<TaskWebhooks["deliveries"]> } {
		// T3's list is a plain read by task id: a task that is gone (its Deliveries dialog still open) has none.
		return { deliveries: this.#webhooks.deliveries(input.id).filter((delivery) => input.acceptAnyOutcome === true || LEGACY_DELIVERY_OUTCOMES.has(delivery.outcome)) };
	}

	getWebhookDelivery(input: { id: string; deliveryId: string; acceptAnyOutcome?: boolean | undefined }): { delivery: NonNullable<ReturnType<TaskWebhooks["delivery"]>> } {
		const delivery = this.#webhooks.delivery(input.id, input.deliveryId);
		if (delivery === undefined || (input.acceptAnyOutcome !== true && !LEGACY_DELIVERY_OUTCOMES.has(delivery.outcome))) throw taskError("Webhook delivery not found.", input.id);
		return { delivery };
	}

	/** A task as T3 is shown it: a webhook task with its URL. */
	#shown(task: Task): Task {
		const webhook = this.#webhooks.endpoint(task);
		return webhook === undefined ? task : { ...task, webhook };
	}

	/** T3's `rescheduleMissedRun`: skip this run and move to the next. With `runError` (0.1.10) the skipped run is the task's
	 * last run, failed, so the task says why it did not run. `task` can be a stale copy (the queue read before a skip
	 * waits on a projection): as T3's conditional UPDATE, a task deleted, run or rescheduled since is left alone, the write
	 * starts from the task as it is now, and the failure is recorded only over the status `task` saw. */
	async #reschedule(task: Task, now: Date, reason: string, runError?: string): Promise<void> {
		const current = this.#tasks.get(task.id);
		if (current === undefined || current.nextRunAt !== task.nextRunAt || current.lastRunAt !== task.lastRunAt) return;
		const next = nextRunAt(current, now);
		this.#log?.info("skipping scheduled task run", { taskId: task.id, reason, missedRunAt: task.nextRunAt, rescheduledTo: next });
		const unchanged = current.lastRunStatus === task.lastRunStatus && current.lastRunError === task.lastRunError;
		await this.#write({ ...current, nextRunAt: next, ...(runError === undefined || !unchanged ? {} : { lastRunStatus: "failed" as const, lastRunError: runError }), updatedAt: now.toISOString() });
	}

	/** T3's `checkGate`: `passed` on exit 0, `skipped` on any other exit, else an error string. */
	async #checkGate(task: Task, script: string): Promise<"passed" | "skipped" | string> {
		let projectId: string = task.projectId;
		let worktreePath: string | undefined;
		if (task.threadId !== null) {
			const thread = await this.#dispatch.thread(task.threadId);
			if (thread === undefined) return "Could not find the thread for the gate script.";
			projectId = thread.projectId;
			worktreePath = this.#dispatch.threadCwd(task.threadId);
		}
		const root = this.#dispatch.projectRoot(projectId);
		const cwd = worktreePath ?? root;
		if (cwd === undefined) return "Could not find the project folder for the gate script.";
		const first = await this.#dispatch.runGate(script, cwd);
		// T3 retries a spawn error in the project root when a worktree folder is gone.
		if (first.startsWith("Gate script could not run:") && root !== undefined && root !== cwd) return this.#dispatch.runGate(script, root);
		return first;
	}

	/** Run `task`: the task as the run left it, and the thread the run went to (null when none started). */
	async #runTask(task: Task, trigger: "scheduled" | "manual" | "webhook", webhook?: { readonly deliveryId: string; readonly prompt: string }, slot?: Date): Promise<{ task: Task; threadId: string | null }> {
		if (this.#activeRuns.has(task.id)) {
			if (trigger !== "scheduled") throw taskError("Schedule task is already running.", task.id);
			return { task, threadId: null };
		}
		this.#activeRuns.add(task.id);
		let startedAtIso: string | undefined;
		try {
			const startedAt = this.#now();
			startedAtIso = startedAt.toISOString();
			// Re-read: the task may have been deleted, paused or postponed since the poll loaded it.
			const active = this.#tasks.get(task.id);
			if (active === undefined) {
				if (trigger !== "scheduled") throw taskError("Schedule task not found.", task.id);
				return { task, threadId: null };
			}
			// The clock can step back after the poll picked a later slot for a missed one (T3 0.1.14).
			if (trigger === "scheduled" && (!active.enabled || active.nextRunAt === null || Date.parse(active.nextRunAt) > startedAt.getTime() || (slot !== undefined && slot.getTime() > startedAt.getTime()))) {
				return { task: active, threadId: null };
			}
			// T3 0.1.11 (#38906): a thread that stays busy would otherwise collect one copy of a recurring task's prompt per
			// interval. While one still waits in its queue this run is skipped; in a held queue (after a Stop) the task also
			// says so. A failed read falls through to the normal send.
			if (trigger === "scheduled" && active.schedule.type !== "once" && active.threadId !== null) {
				const occurrence = await this.#dispatch.queuedOccurrence(active.id, active.threadId).catch(() => null);
				if (occurrence !== null) {
					await this.#reschedule(active, startedAt, "previous occurrence still queued", occurrence === "held" ? HELD_OCCURRENCE : undefined);
					return { task: this.#tasks.get(task.id) ?? active, threadId: null };
				}
			}

			// T3 0.1.17's gate script: only a timed run checks it. A skipped slot is skipped, not failed; an error is recorded.
			if (trigger === "scheduled" && active.gateScript !== undefined) {
				const gate = await this.#checkGate(active, active.gateScript);
				if (gate !== "passed") {
					const after = this.#now();
					await this.#reschedule(active, new Date(Math.max(startedAt.getTime(), after.getTime())), "gate script did not pass", gate === "skipped" ? undefined : gate);
					return { task: this.#tasks.get(task.id) ?? active, threadId: null };
				}
				// A pause or edit while the gate ran wins over this run.
				const current = this.#tasks.get(task.id);
				if (current === undefined || current.updatedAt !== active.updatedAt) return { task: current ?? active, threadId: null };
			}

			// T3's `WebhookDeliverySkipped`: a delivery that waited is skipped, before anything is written about a run, when the
			// task was paused, made again under its id, or given another trigger; the reason goes on the delivery alone.
			if (webhook !== undefined) {
				const reason =
					active.createdAt !== task.createdAt
						? "The task was replaced before this delivery ran."
						: active.schedule.type !== "webhook"
							? "The task's trigger changed before this delivery ran."
							: !active.enabled
								? "The task was paused before this delivery ran."
								: null;
				if (reason !== null) throw new Error(reason);
			}

			// A new run is the one to follow (T3's `markRunning` clears the pending outcome).
			this.#pendingOutcomes.delete(active.id);
			await this.#write({ ...active, updatedAt: startedAtIso, lastRunAt: startedAtIso, lastRunStatus: "running", lastRunError: null });

			const fireKey = webhook === undefined ? `${active.id}:${startedAt.getTime()}:${trigger}` : `${active.id}:webhook:${webhook.deliveryId}`;
			const prompt = webhook?.prompt ?? active.prompt;
			const commandId = `scheduled-task:${fireKey}`;
			const messageId = `scheduled-task-message:${fireKey}`;
			let lastRunError: string | null = null;
			let threadId: string | null = null;
			try {
				const origin: MessageOrigin = { kind: "task", key: `task:${active.id}`, id: active.id, name: active.title };
				if (active.threadId === null) {
					const fallback = this.#fallbackModel(active);
					if (fallback !== undefined) this.#log?.warn("scheduled task's model is not in the catalog: this run uses the project's default model", { taskId: active.id, model: active.modelSelection.model, fallback: fallback.model });
					// A run carries the task's provenance, as T3's `ScheduledTaskService` dispatches it.
					const launched = await this.#dispatch.launch({ commandId, messageId, projectId: active.projectId, title: active.title, text: prompt, modelSelection: fallback ?? active.modelSelection, provenance: { createdBy: active.createdBy, creationSource: active.creationSource }, origin });
					threadId = typeof launched === "string" ? launched : null;
					// A one-thread task keeps the thread its first run made (T3's `bindThread`).
					if (threadId !== null && scheduledTaskThreadMode(active) !== "new_thread") await this.#bindThread(active, threadId);
				} else {
					await this.#dispatch.queue({ commandId, messageId, projectId: active.projectId, threadId: active.threadId, text: prompt, provenance: { createdBy: active.createdBy, creationSource: active.creationSource }, origin, ...(active.sendMode === "auto" ? { mode: "auto" as const } : {}) });
					threadId = active.threadId;
				}
			} catch (error) {
				lastRunError = errorMessage(error);
				// T3 records it on the task alone. Logged too, so a task that fails on every run shows in the host's log; a
				// webhook delivery's failure is logged with its delivery (`TaskWebhooks`).
				if (webhook === undefined) this.#log?.warn("scheduled task run failed", { taskId: active.id, threadId: threadId ?? active.threadId, error: lastRunError });
			}

			const completedAt = this.#now();
			const current = this.#tasks.get(task.id);
			const source = current ?? active;
			const completed: Task = {
				...source,
				updatedAt: completedAt.toISOString(),
				lastRunAt: startedAtIso,
				nextRunAt: nextRunAfterRun({ ...source, lastRunAt: startedAtIso }, completedAt),
				lastRunStatus: lastRunError === null ? "succeeded" : "failed",
				lastRunError,
				runCount: source.runCount + 1,
			};
			// Only the row this run marked: a task deleted (and recreated) mid-run is not stamped.
			const written = current !== undefined && current.lastRunStatus === "running" && current.lastRunAt === startedAtIso;
			// The run to follow is stored with its record (T3's `markCompleted`), so a restart before its end follows it again.
			const followed = written && lastRunError === null ? threadId : null;
			if (followed !== null) this.#pendingOutcomes.set(active.id, { threadId: followed, messageId });
			if (written) await this.#write(completed);
			if (followed !== null) this.#followRun(active.id, startedAtIso, followed, messageId);
			return { task: completed, threadId: lastRunError === null ? threadId : null };
		} catch (error) {
			// Anything failing after the mark leaves the task `running`, which the poll skips forever: record the attempt.
			const current = this.#tasks.get(task.id);
			if (current !== undefined && current.lastRunStatus === "running" && current.lastRunAt === startedAtIso) {
				try {
					const now = this.#now();
					// The run's record was not stored, so there is no run to follow.
					this.#pendingOutcomes.delete(task.id);
					await this.#write({ ...current, lastRunStatus: "failed", lastRunError: errorMessage(error), nextRunAt: nextRunAfterRun(current, now), updatedAt: now.toISOString(), runCount: current.runCount + 1 });
				} catch (releaseError) {
					this.#log?.warn("could not release a stuck scheduled task run", { taskId: task.id, error: errorMessage(releaseError) });
				}
			}
			throw error;
		} finally {
			this.#activeRuns.delete(task.id);
		}
	}

	/**
	 * The project's default model, for a task whose own model the catalog no longer has (one removed from the models
	 * file): undefined when the catalog has the task's model, or has no project default to use. Unlike T3, which fails
	 * such a run every time until someone edits the task: a task runs with no one watching, and an agent's task cannot be
	 * given another model through MCP.
	 */
	#fallbackModel(task: Task): Task["modelSelection"] | undefined {
		if (this.#dispatch.missingModel(task.modelSelection) === undefined) return undefined;
		const fallback = this.#dispatch.projectDefaultModel(task.projectId);
		return fallback === null || this.#dispatch.missingModel(fallback) !== undefined ? undefined : fallback;
	}

	/**
	 * T3's `recordRunOutcome`, started once a run's dispatch is recorded: the provider can still fail the turn after its
	 * message was accepted, so the run is followed to its end, for up to a day. A one-time task whose run completed at or
	 * after its time is spent and removed (its thread stays); a paused one's `nextRunAt` is null too, so the time is what
	 * tells a manual run before it. A run that did not complete fails the task with its provider's error or T3's words for
	 * how it ended. Either applies only while the task still shows this run, as succeeded or held behind a Stop. The run
	 * stays stored with the task until its end is read (T3's `finished`): a host that stops meanwhile follows it again.
	 */
	#followRun(taskId: string, startedAtIso: string, threadId: string, messageId: string): void {
		// T3's `finished`: once the run's end is read, the task no longer stores it, as part of what that end writes, or else
		// on its own (`before`: the task as the end found it).
		let finished = false;
		let before: Task | undefined;
		const following = (async () => {
			const outcome = await this.#dispatch.runOutcome(threadId, messageId, RUN_OUTCOME_WAIT_MS, this.#stopFollowing.signal);
			// A host that stops keeps the run stored, and follows it again when it starts; so does a run that has not ended
			// within the wait (T3: "if (!isTerminalRunStatus(run.status)) return").
			if (this.#stopFollowing.signal.aborted || outcome === undefined) return;
			finished = this.#pendingOutcomes.get(taskId)?.messageId === messageId && this.#pendingOutcomes.delete(taskId);
			before = this.#tasks.get(taskId);
			const current = this.#tasks.get(taskId);
			if (outcome === null || current === undefined || current.lastRunAt !== startedAtIso) return;
			// T3 0.1.14's `clearHeldWarning`: the held occurrence ran after all, completed or as a steer in another run, so the
			// task no longer says it is held.
			if (outcome.status === "steered") {
				if (current.lastRunStatus === "failed" && current.lastRunError === HELD_OCCURRENCE) await this.#write({ ...current, lastRunStatus: "succeeded", lastRunError: null });
				return;
			}
			if (outcome.status === "completed") {
				if (current.lastRunStatus === "failed" && current.lastRunError === HELD_OCCURRENCE) {
					await this.#write({ ...current, lastRunStatus: "succeeded", lastRunError: null });
					return;
				}
				if (current.lastRunStatus === "succeeded" && current.nextRunAt === null && current.schedule.type === "once" && Date.parse(startedAtIso) >= Date.parse(current.schedule.runAt)) {
					await this.#remove([taskId], "Could not delete schedule task.");
				}
				return;
			}
			if (current.lastRunStatus !== "succeeded" && !(current.lastRunStatus === "failed" && current.lastRunError === HELD_OCCURRENCE)) return;
			await this.#write({ ...current, lastRunStatus: "failed", lastRunError: outcome.error ?? UNSUCCESSFUL_RUN_ERRORS[outcome.status] });
		})()
			.then(async () => {
				const current = this.#tasks.get(taskId);
				if (finished && current !== undefined && current === before) await this.#write(current);
			})
			.catch((error: unknown) => this.#log?.warn("could not record scheduled run outcome", { taskId, error: errorMessage(error) }));
		this.#following.add(following);
		void following.finally(() => this.#following.delete(following));
	}

	/**
	 * T3's `bindThread`: the task as it is now takes `threadId`, unless it was replaced, moved to another project,
	 * bound, or switched to new threads meanwhile. The run already started the thread, so a failed write only costs
	 * the binding. A thread deleted before the binding landed already ran its task cleanup, so that cleanup runs here.
	 */
	async #bindThread(task: Task, threadId: string): Promise<void> {
		try {
			const current = this.#tasks.get(task.id);
			if (current !== undefined && current.createdAt === task.createdAt && current.projectId === task.projectId && current.threadId === null && scheduledTaskThreadMode(current) !== "new_thread") {
				await this.#write({ ...current, threadId: threadId as Task["threadId"] });
			}
			if ((await this.#dispatch.thread(threadId)) === undefined) await this.deleteForThread(threadId);
		} catch (error) {
			this.#log?.warn("could not bind a scheduled task to its first thread", { taskId: task.id, threadId, error: errorMessage(error) });
		}
	}

	/** T3's `requireDestinationThread`: a task is pointed only at a live, unarchived thread of its project. */
	async #requireDestinationThread(threadId: string, projectId: string, taskId: string): Promise<void> {
		const thread = await this.#dispatch.thread(threadId);
		if (thread === undefined) throw taskError("That thread no longer exists.", taskId);
		if (thread.archived) throw taskError("That thread is archived. Unarchive it or pick another destination.", taskId);
		if (thread.projectId !== projectId) throw taskError("That thread belongs to a different project.", taskId);
	}

	// ---- the RPCs ---------------------------------------------------------------------------------------------

	/** T3's order: most recently created first, then id (not the last change: toggles, runs and edits rewrite it, and
	 * clients render the order as it is, so rows would move under the pointer). */
	/** The tasks, newest first, and (T3 0.1.11) the zone fixed-time schedules run in: the host's, which T3 shows
	 * in a schedule's label. */
	list(): { tasks: Task[]; timeZone: string } {
		return {
			tasks: [...this.#tasks.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id)).map((task) => this.#shown(task)),
			timeZone: DateTime.zoneToString(DateTime.zoneMakeLocal()),
		};
	}

	onChange(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	async upsert(input: ScheduledTaskUpsertInput): Promise<{ task: Task }> {
		if (!this.#ready) await this.load();
		// This host's `request_secret` gives a name, not T3's one-use reference: refused by name, before anything is saved.
		if (input.schedule.type === "webhook" && input.schedule.signature?.secretRef !== undefined) throw taskError(SECRET_REF_UNSUPPORTED, input.id);
		// T3 stores a worktree request on a folder that cannot hold a worktree, Scratch or one that is not a Git
		// repository, as the root (ScheduledTaskService.upsert). Any other worktree request is refused: every run here is
		// at the project root, so it would silently run somewhere else.
		const workspaceStrategy: Task["workspaceStrategy"] =
			input.workspaceStrategy.type === "worktree" && (this.#dispatch.isScratchProject(input.projectId) || (await this.#dispatch.isNonGitProject(input.projectId))) ? { type: "root" } : input.workspaceStrategy;
		if (workspaceStrategy.type !== "root") throw taskError(WORKTREES_UNSUPPORTED, input.id);
		// pi's only modes, as the thread commands answer them (rpc.ts): a task must not run in a mode it did not ask for.
		if (input.runtimeMode !== "full-access") throw taskError(FULL_ACCESS_ONLY, input.id);
		if (input.interactionMode !== "default") throw taskError(NO_PLAN_MODE, input.id);
		const now = this.#now();
		const id = input.id ?? `scheduled-task:${input.commandId ?? randomUUID()}`;
		const existing = this.#tasks.get(id);
		if (input.requireExisting === true && existing === undefined) throw taskError("Schedule task not found.", id);
		// T3's thread modes (0.1.9). `fresh_session` starts each run without the thread's earlier context, which no
		// thread here can do (`freshContext`, dispatch.ts): refused on save, not run as something else.
		const threadMode = resolveThreadMode(input, existing);
		if (threadMode === "fresh_session") throw taskError(FRESH_SESSION_UNSUPPORTED, id);
		// Omitted or null keeps the stored thread, which a first run may have bound since the form opened; T3 0.1.12's
		// `unbindThread` says the user cleared it, so the next run starts one.
		const keptThreadId = input.threadId ?? (input.unbindThread === true ? null : (existing?.threadId ?? null));
		// A bound thread belongs to its project, so moving the task leaves it for a new one.
		const movedOffThread = existing !== undefined && existing.projectId !== input.projectId && keptThreadId === existing.threadId;
		const threadId = threadMode === "new_thread" || movedOffThread ? null : keptThreadId;
		// An unchanged destination is not rechecked, so a task on an archived thread stays editable.
		if (threadId !== null && threadId !== existing?.threadId) await this.#requireDestinationThread(threadId, input.projectId, id);
		// Omitted keeps the stored gate; null clears it (T3's upsert).
		const gateScript = input.gateScript === undefined ? existing?.gateScript : input.gateScript;
		// A one-time run's time is stored as UTC ISO, as T3 stores it.
		const stored = existing?.schedule.type === "webhook" ? existing.schedule : undefined;
		const schedule: Task["schedule"] =
			input.schedule.type === "once"
				? { type: "once", runAt: new Date(Date.parse(input.schedule.runAt)).toISOString() }
				: input.schedule.type === "webhook"
					? // T3's rule: the signature check as given (its secret is kept apart), and a client that names no dedupe or
						// filters keeps the stored ones; an empty filter list clears them.
						{
							type: "webhook",
							signature: input.schedule.signature == null ? null : { header: input.schedule.signature.header.toLowerCase(), encoding: input.schedule.signature.encoding, prefix: input.schedule.signature.prefix },
							maxDeliveryAgeMinutes: input.schedule.maxDeliveryAgeMinutes ?? null,
							...((input.schedule.dedupe ?? stored?.dedupe) === undefined ? {} : { dedupe: input.schedule.dedupe ?? stored?.dedupe }),
							...(((input.schedule.filters ?? stored?.filters)?.length ?? 0) === 0 ? {} : { filters: input.schedule.filters ?? stored?.filters }),
						}
					: input.schedule;
		// Editing a title or prompt must not postpone (or resurrect) a due run: only schedule/enabled changes restart it.
		const scheduleUnchanged = existing !== undefined && existing.enabled === input.enabled && isSameSchedule(existing.schedule, schedule);
		if (!scheduleUnchanged) requireFutureOnce({ enabled: input.enabled, schedule }, now, id);
		const task: Task = {
			id: id as Task["id"],
			title: input.title,
			prompt: input.prompt,
			enabled: input.enabled,
			schedule,
			projectId: input.projectId,
			threadId,
			threadMode,
			sendMode: input.sendMode ?? existing?.sendMode ?? "queue",
			workspaceStrategy,
			modelSelection: input.modelSelection,
			runtimeMode: input.runtimeMode,
			interactionMode: input.interactionMode,
			createdBy: existing?.createdBy ?? input.createdBy ?? "user",
			// Since 0.1.14 an edit keeps the source a task was made from (T3's save no longer writes `creation_source` over).
			creationSource: existing?.creationSource ?? input.creationSource ?? "web",
			createdAt: existing?.createdAt ?? now.toISOString(),
			updatedAt: now.toISOString(),
			nextRunAt: scheduleUnchanged ? existing.nextRunAt : nextRunAt({ enabled: input.enabled, schedule }, now),
			// Run state is the run's: a save never overwrites it.
			lastRunAt: existing?.lastRunAt ?? null,
			lastRunStatus: existing?.lastRunStatus ?? "never",
			lastRunError: existing?.lastRunError ?? null,
			runCount: existing?.runCount ?? 0,
			...(gateScript == null ? {} : { gateScript }),
		};
		// A webhook task's URL and secret, before the task that shows them; a task that stops being one loses them.
		if (input.schedule.type === "webhook") {
			try {
				await this.#webhooks.save(task, input.schedule.signature);
			} catch (cause) {
				throw taskError(errorMessage(cause), id);
			}
		} else if (existing?.schedule.type === "webhook") await this.#webhooks.remove(id);
		await this.#write(task);
		return { task: this.#shown(task) };
	}

	async setEnabled(input: { id: string; enabled: boolean }): Promise<{ task: Task }> {
		if (!this.#ready) await this.load();
		const existing = this.#load(input.id);
		if (existing.enabled === input.enabled) return { task: this.#shown(existing) };
		const now = this.#now();
		requireFutureOnce({ enabled: input.enabled, schedule: existing.schedule }, now, input.id);
		const task = { ...existing, enabled: input.enabled, nextRunAt: nextRunAt({ enabled: input.enabled, schedule: existing.schedule }, now), updatedAt: now.toISOString() };
		await this.#write(task);
		return { task: this.#shown(task) };
	}

	/** T3's `ScheduledTaskService.deleteForThread` (run by a thread deletion's `scheduled-tasks.cleanup` effect): the
	 * tasks bound to the deleted thread go with it, rather than failing on every run. */
	async deleteForThread(threadId: string): Promise<void> {
		if (!this.#ready) await this.load();
		const removed = [...this.#tasks.values()].filter((task) => task.threadId === threadId);
		if (removed.length === 0) return;
		await this.#remove(removed.map((task) => task.id), "Could not delete thread's schedule tasks.");
	}

	/** T3's `ScheduledTaskService.moveThreadTasks` (run by a thread's move to another project): the tasks bound to the
	 * moved threads go with them, so a run is not refused for a thread of another project. */
	async moveThreadTasks(input: { readonly threadIds: readonly string[]; readonly projectId: string }): Promise<void> {
		if (input.threadIds.length === 0) return;
		if (!this.#ready) await this.load();
		const moved = [...this.#tasks.values()].filter((task) => task.projectId !== input.projectId && task.threadId !== null && input.threadIds.includes(task.threadId));
		for (const task of moved) await this.#write({ ...task, projectId: input.projectId as Task["projectId"] });
	}

	async delete(input: { id: ScheduledTaskId }): Promise<{ id: ScheduledTaskId }> {
		if (!this.#ready) await this.load();
		if (this.#tasks.has(input.id)) await this.#remove([input.id], "Could not delete schedule task.");
		return { id: input.id };
	}

	/** Run a task now: the task as the run left it, and the thread it went to (T3's `runTask`; the RPC answers the task). */
	async runNow(input: { id: string }): Promise<{ task: Task; threadId: string | null }> {
		if (!this.#ready) await this.load();
		const task = this.#load(input.id);
		if (task.schedule.type === "webhook") throw taskError("Webhook tasks run when their URL receives a request.", input.id);
		try {
			const ran = await this.#runTask(task, "manual");
			return { ...ran, task: this.#shown(ran.task) };
		} catch (cause) {
			// T3 passes its own refusals through ("Schedule task is already running.") and wraps only other failures.
			throw cause instanceof ScheduledTaskError ? cause : taskError("Could not run schedule task.", input.id, cause);
		}
	}

	#load(id: string): Task {
		const task = this.#tasks.get(id);
		if (task === undefined) throw taskError("Schedule task not found.", id);
		return task;
	}

	/** Store one task. Memory changes first, so a read right after the call sees it; a commit that fails puts the
	 * previous task back (memory follows the store) and is refused with the typed error. */
	async #write(task: Task): Promise<void> {
		const previous = this.#tasks.get(task.id);
		this.#tasks.set(task.id, task);
		this.#notify();
		const pending = this.#pendingOutcomes.get(task.id);
		const encoded = { ...(encodeTask(task) as Record<string, JsonValue>), ...(pending === undefined ? {} : { pendingOutcome: pending }) } as JsonValue;
		try {
			await this.#harness.commit(async (tx) => {
				const doc = await tx.doc(ScheduledTasksDoc);
				const index = doc.tasks.findIndex((entry) => (entry as { id?: unknown }).id === task.id);
				if (index < 0) doc.tasks.push(encoded);
				else doc.tasks[index] = encoded;
			}, BACKGROUND_CONTEXT);
		} catch (error) {
			if (this.#tasks.get(task.id) === task) {
				if (previous === undefined) this.#tasks.delete(task.id);
				else this.#tasks.set(task.id, previous);
				this.#notify();
			}
			throw taskError("Could not save schedule task.", task.id, error);
		}
	}

	/** Drop tasks, the same way: memory first, put back if the commit fails. */
	async #remove(ids: readonly string[], refusal: string): Promise<void> {
		const removed = ids.flatMap((id) => {
			const task = this.#tasks.get(id);
			return task === undefined ? [] : [task];
		});
		for (const task of removed) this.#tasks.delete(task.id);
		for (const task of removed) this.#pendingOutcomes.delete(task.id);
		this.#notify();
		try {
			await this.#harness.commit(async (tx) => {
				const doc = await tx.doc(ScheduledTasksDoc);
				doc.tasks = doc.tasks.filter((entry) => !ids.includes((entry as { id?: string }).id ?? ""));
			}, BACKGROUND_CONTEXT);
			for (const task of removed) await this.#webhooks.remove(task.id).catch((error) => this.#log?.warn("a deleted task's webhook was not removed", { taskId: task.id, error: errorMessage(error) }));
		} catch (error) {
			for (const task of removed) if (!this.#tasks.has(task.id)) this.#tasks.set(task.id, task);
			this.#notify();
			throw taskError(refusal, ids.length === 1 ? ids[0] : undefined, error);
		}
	}

	#notify(): void {
		for (const listener of this.#listeners) {
			try {
				listener();
			} catch (error) {
				this.#log?.warn("scheduled tasks listener failed", { error: errorMessage(error) });
			}
		}
	}
}

/** The two dispatch paths over the bridge: T3's `threadLaunch.launch` is our launch (root workspace — the only one this
 * host has), `sendToThread(mode: "queue")` is `message.dispatch` with `queue_after_active`. */
export function scheduledTaskDispatch(bridge: Bridge): ScheduledTaskDispatch {
	return {
		launch: async (input) =>
			bridge.launchThread({
				commandId: input.commandId,
				projectId: input.projectId,
				title: input.title,
				modelSelection: input.modelSelection,
				workspaceStrategy: { type: "root" },
				initialMessage: { messageId: input.messageId, text: input.text },
				provenance: input.provenance,
				...(input.origin === undefined ? {} : { origin: input.origin }),
			}),
		queue: async (input) => {
			// T3's sendToThread refuses a thread that is gone or belongs to another project; at boot, once the list is in.
			await bridge.loaded();
			if (bridge.threadProjectId(input.threadId) !== input.projectId) throw new Error(`Thread ${input.threadId} was not found in project ${input.projectId}.`);
			// The commandId is the message's request id: pi-durable queues a retried run's message once. `auto` steers a
			// running turn (the bridge's steer-or-start path), else starts one.
			await bridge.sendMessage({ threadId: input.threadId, commandId: input.commandId, messageId: input.messageId, text: input.text, mode: input.mode === "auto" ? "steer" : "queue", provenance: input.provenance, ...(input.origin === undefined ? {} : { origin: input.origin }) });
		},
		projectRoot: (projectId) => bridge.config.registry.list().find((project) => project.id === projectId)?.cwd,
		threadCwd: (threadId) => (bridge.hasThread(threadId) ? (bridge.threadShell(threadId).worktreePath ?? undefined) : undefined),
		runGate: async (script, cwd) => {
			const run = await bridge.config.env.exec(["/bin/sh", "-c", script], { cwd, timeout: GATE_TIMEOUT_SECONDS }, bridge.config.context ?? BACKGROUND_CONTEXT);
			if (!run.ok) return run.error.code === "timeout" ? `Gate script timed out after ${GATE_TIMEOUT_SECONDS} seconds.` : `Gate script could not run: ${run.error.message}`;
			return run.value.exitCode === 0 ? "passed" : "skipped";
		},
		isScratchProject: (projectId) => bridge.isScratchProject(projectId),
		thread: async (threadId) => {
			await bridge.loaded();
			const thread = bridge.threadRecord(threadId);
			return thread === undefined ? undefined : { projectId: thread.projectId, archived: thread.archivedAt !== undefined };
		},
		// The queued runs' messages name their task (`SCHEDULED_MESSAGE_ID`, read by the projection).
		queuedOccurrence: async (taskId, threadId) => {
			if (!bridge.hasThread(threadId)) return null;
			const { projection } = await bridge.projection(threadId);
			const ofTask = new Set(projection.messages.filter((message) => message.scheduledTaskId === taskId).map((message) => message.id));
			const occurrences = projection.runs.filter((run) => run.status === "queued" && ofTask.has(run.userMessageId));
			return occurrences.some((run) => run.queueHeld === true) ? "held" : occurrences.length > 0 ? "queued" : null;
		},
		runOutcome: async (threadId, messageId, timeoutMs, signal) => {
			// A run stored with its task is followed again at boot, before the thread list may have loaded. A list that never
			// loads (the bridge logs why) must not hold up the host's stop, which waits for its follows.
			if (!(await loadedUnless(bridge, signal))) return null;
			if (!bridge.hasThread(threadId)) return null;
			// T3 follows a run its first read finds; a slash command this host answers on the spot starts none.
			if (!(await bridge.projection(threadId)).projection.runs.some((run) => run.userMessageId === messageId)) return null;
			try {
				return await bridge.waitFor(threadId, (projection) => scheduledRunOutcome(projection, messageId), timeoutMs, signal);
			} catch (error) {
				// A Stop of the host, or the thread deleted meanwhile. T3 cancels a deleted thread's active runs first, so its task
				// records "The run was cancelled."; here the deletion stops the run, which this wait reads as stopped (or, for a
				// message still queued, cancelled) when the thread shows it before it is gone, and as nothing otherwise.
				if (signal.aborted || !bridge.hasThread(threadId)) return null;
				throw error;
			}
		},
		dispatched: async (run) => {
			// Read while the scheduled tasks load, which the host's start waits for: a list that never loads gives up, and the
			// run counts as accepted, as a read that fails does.
			await loadedWithin(bridge, THREADS_LOAD_WAIT_MS);
			const threadIds = run.threadId !== null ? [run.threadId] : bridge.threadRecords().filter((thread) => thread.projectId === run.projectId && thread.createdAt >= run.since).map((thread) => thread.threadId);
			for (const threadId of threadIds) {
				if (!bridge.hasThread(threadId)) continue;
				const { projection } = await bridge.projection(threadId);
				if (projection.messages.some((message) => run.messageIds.includes(message.id))) return true;
			}
			return false;
		},
		isNonGitProject: async (projectId) => {
			const project = bridge.config.registry.list().find((candidate) => candidate.id === projectId);
			return project !== undefined && !(await isGitRepository(bridge.config.env, project.cwd, bridge.config.context ?? BACKGROUND_CONTEXT));
		},
		missingModel: (selection) => bridge.missingModel(selection),
		providerListed: (model) => bridge.providerListed(model),
		// As `schedule_task` picks a model for a caller outside a thread.
		projectDefaultModel: (projectId) => resolveProjectSettings(bridge.config.settings.current(), ProjectId.make(projectId), null).settings.defaultModelSelection,
	};
}

/** How long a dispatch read at boot waits for the thread list. */
const THREADS_LOAD_WAIT_MS = 60_000;

/** Whether the thread list loaded before `signal` aborted. */
async function loadedUnless(bridge: Bridge, signal: AbortSignal): Promise<boolean> {
	if (signal.aborted) return false;
	// The signal is the host's, which outlives every follow: its listener goes once the list is in.
	let aborted: () => void = () => {};
	try {
		await Promise.race([bridge.loaded(), new Promise<void>((resolve) => signal.addEventListener("abort", (aborted = () => resolve()), { once: true }))]);
	} finally {
		signal.removeEventListener("abort", aborted);
	}
	return !signal.aborted;
}

/** The thread list, or a failure after `ms`. */
async function loadedWithin(bridge: Bridge, ms: number): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			bridge.loaded(),
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error("the thread list has not loaded")), ms);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * How the run that carries `messageId` ended, read from its thread's projection for T3's `recordRunOutcome`: `undefined`
 * while it has not, `null` when there is nothing to record. A run is found by its message, not its id: a queued
 * message's run is renamed when pi places it. A queued message with no run of its own was removed from the queue (gone:
 * T3 cancels its run) or sent as a steer, into the run it steers (`steered`: T3 passes over the cancel that leaves).
 */
export function scheduledRunOutcome(projection: OrchestrationV2ThreadProjection, messageId: string): ScheduledRunOutcome | null | undefined {
	const runs = projection.runs.filter((run) => run.userMessageId === messageId);
	const run = runs.find((candidate) => candidate.status !== "rolled_back") ?? runs[0];
	if (run === undefined) {
		const message = projection.messages.find((candidate) => candidate.id === messageId);
		return message === undefined ? { status: "cancelled", error: null } : message.runId !== null ? { status: "steered", error: null } : null;
	}
	if (run.status === "completed") return { status: "completed", error: null };
	if (run.status !== "failed" && run.status !== "interrupted" && run.status !== "cancelled" && run.status !== "rolled_back") return undefined;
	return { status: run.status, error: latestRootProviderFailure(run, projection.turnItems)?.message ?? null };
}

/**
 * T3's `CheckpointStore.isGitRepository` (GitVcsDriver's work-tree probe), through the environment: a folder in a work
 * tree is one. Git missing, a folder that is not there, "not a git repository", a bare repository or the inside of a
 * `.git` are not; any other failure is not an answer, and reads as a repository, as T3's caller reads it.
 */
async function isGitRepository(env: ExecutionEnv, cwd: string, context: Context): Promise<boolean> {
	let stdout = "";
	let stderr = "";
	const run = await env.exec(
		["git", "rev-parse", "--is-inside-work-tree"],
		{ cwd, env: { LC_ALL: "C" }, timeout: 5_000, onOutput: (text, _context, info) => void (info.stream === "stdout" ? (stdout += text) : (stderr += text)) },
		context,
	);
	if (!run.ok) return run.error.code !== "spawn_error";
	if (run.value.exitCode === 0) return stdout.trim() === "true";
	const missing = await env.exists(cwd, context);
	return !(stdout.startsWith("false") || /^fatal: (?:not a git repository|cannot use bare repository)/m.test(stderr) || (missing.ok && !missing.value));
}
