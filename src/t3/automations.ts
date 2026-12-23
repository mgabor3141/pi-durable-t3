// Automations: durable deterministic programs whose result can wake a model thread. A run is a pi-durable background task
// in one hidden internal conversation: each step (codemode or bash) checkpoints its JSON result, waits/signals sleep
// without holding a process, and restart recovery resumes at the last checkpoint. Model wakeups go through the bridge's
// ordinary launch/message path; an awaited wake watches the thread from outside the task and is delivered back as a
// pi-durable signal.
import type { MessageOrigin } from "./message-origin.ts";
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context, withAbortSignal } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
	configure,
	defineDoc,
	defineDocFamily,
	defineExtension,
	defineSignal,
	defineTask,
	defineTool,
	type Extension,
	type Harness,
	type NextTaskState,
	type RunningTask,
	type Task,
	type TaskId,
	type TaskRuntime,
	type Tx,
	section,
} from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { num, opt, str, unknown as jsonAny } from "@earendil-works/pi-schema";
import { ProjectId } from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import type { Bridge } from "./bridge.ts";
import {
	DAILY_GRACE_MS,
	currentDailySlot,
	definitionSummary,
	loadAutomations,
	nextTriggerDue,
	triggerKey,
	validateStepResult,
	type AutomationStep,
	type LoadedAutomation,
	type LoadedAutomations,
	type StepResult,
} from "./automation-definition.ts";
import { runAutomationStep } from "./automation-scripts.ts";
import { object } from "./schema.ts";
import type { Logger } from "./logging.ts";

/** The route prefix automation webhooks use. */
export const AUTOMATION_HOOK_ROUTE_PREFIX = "/api/automation-hooks";
const AUTOMATION_TASK_NAME = "t3.automation.run";
const RUN_KEEP = 500;
const SIGNAL_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const WATCH_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const PROVENANCE = { createdBy: "agent", creationSource: "server" } as const;

const StateDoc = defineDocFamily<{ state: JsonValue; version: number }, { state: JsonValue; version: number }>({
	kind: "pi-durable-t3.automation-state",
	version: 1,
	scope: "session",
	family: true,
	initial: (seed) => seed,
	checkpointWhen: () => true,
});

const RunsDoc = defineDoc<{ runs: JsonValue[] }>({
	kind: "pi-durable-t3.automation-runs",
	version: 1,
	scope: "session",
	initial: () => ({ runs: [] }),
	checkpointWhen: () => true,
});

const ScheduleDoc = defineDoc<{ states: JsonValue }>({
	kind: "pi-durable-t3.automation-schedules",
	version: 1,
	scope: "session",
	initial: () => ({ states: {} }),
	checkpointWhen: () => true,
});

const WatchesDoc = defineDoc<{ watches: JsonValue[] }>({
	kind: "pi-durable-t3.automation-watches",
	version: 1,
	scope: "session",
	initial: () => ({ watches: [] }),
	checkpointWhen: () => true,
});

const MetaDoc = defineDoc<{ conversationId?: number }>({
	kind: "pi-durable-t3.automations",
	version: 1,
	scope: "session",
	initial: () => ({}),
	checkpointWhen: () => true,
});

const HookDoc = defineDocFamily<{ hook: JsonValue | null }, { hook: JsonValue | null }>({
	kind: "pi-durable-t3.automation-hook",
	version: 1,
	scope: "session",
	family: true,
	initial: (seed) => seed,
	checkpointWhen: () => true,
});

const WakeSignal = defineSignal({
	name: "t3.automation.wake",
	version: 1,
	schema: object({ status: str(), threadId: str(), messageId: str(), answer: opt(str()), error: opt(str()) }),
});

const WaitSignal = defineSignal({
	name: "t3.automation.wait",
	version: 1,
	schema: object({ value: jsonAny() }),
});

type AutomationTriggerValue = {
	readonly type: "manual" | "every" | "daily" | "webhook";
	readonly payload: JsonValue;
};

type AutomationTaskInput = {
	readonly automation: string;
	readonly runId: string;
	readonly definition: LoadedAutomation;
	readonly trigger: AutomationTriggerValue;
	readonly initialState: JsonValue;
	readonly initialStateVersion: number;
};

type AutomationCheckpoint = {
	readonly phase: "step" | "wake" | "awaitWake" | "wait" | "afterWait";
	readonly step: string;
	readonly occurrence: number;
	readonly attempt: number;
	readonly state: JsonValue;
	readonly stateVersion: number;
	readonly previous: JsonValue;
	readonly model: JsonValue;
	readonly wait: JsonValue;
	readonly result: JsonValue;
	readonly wake?: { readonly key?: string; readonly threadId: string; readonly messageId: string };
	readonly waitState?: { readonly name: string; readonly key?: string; readonly timeoutMs?: number };
};

type AutomationTaskResult =
	| { readonly status: "completed"; readonly output: JsonValue }
	| { readonly status: "skipped"; readonly reason: string };

type AutomationRunTask = Task<AutomationTaskInput, AutomationCheckpoint, AutomationTaskResult, object>;
type AutomationRunningTask = RunningTask<AutomationTaskInput, AutomationCheckpoint, AutomationTaskResult>;
type AutomationTaskRuntime = TaskRuntime<AutomationTaskInput, AutomationCheckpoint, AutomationTaskResult, object>;

type AutomationRunStatus = "pending" | "running" | "waiting" | "completed" | "skipped" | "failed" | "aborted";

type AutomationRunRecord = {
	automation: string;
	runId: string;
	taskId: number;
	trigger: JsonValue;
	status: AutomationRunStatus;
	currentStep: string | null;
	steps: JsonValue[];
	createdAt: number;
	updatedAt: number;
	threadId: string | null;
	waiting: JsonValue | null;
	output: JsonValue | null;
	error: string | null;
};

type WakeWatch = { readonly key: string; readonly taskId: number; readonly threadId: string; readonly messageId: string };
type HookRecord = { readonly token: string; readonly replayKeys: { readonly key: string; readonly expiresAt: number }[] };

export type AutomationWebhookRequest = {
	readonly automation: string;
	readonly hook: string;
	readonly token: string;
	readonly method: string;
	readonly path: string;
	readonly query: string;
	readonly headers: Readonly<Record<string, string>>;
	readonly body: Uint8Array;
	readonly bodyText: string;
};

export type AutomationWebhookResult =
	| { readonly _tag: "accepted"; readonly deliveryId: string; readonly outcome: "accepted" | "duplicate" }
	| { readonly _tag: "not_found" }
	| { readonly _tag: "disabled" }
	| { readonly _tag: "rejected_signature" };

export class AutomationError extends Error {}

function plainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function jsonClone<T extends JsonValue>(value: T): T {
	return JSON.parse(JSON.stringify(value)) as T;
}

function deterministicId(prefix: string, payload: string): string {
	return `${prefix}-${createHash("sha256").update(payload).digest("hex").slice(0, 20)}`;
}

function sameSecret(a: string, b: string): boolean {
	return timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message || String(error) : String(error);
}

function hookRecord(value: unknown): HookRecord | undefined {
	if (!plainObject(value) || typeof value.token !== "string" || !Array.isArray(value.replayKeys)) return undefined;
	return value as unknown as HookRecord;
}

function wakeWatch(value: unknown): WakeWatch | undefined {
	if (!plainObject(value) || typeof value.key !== "string" || typeof value.taskId !== "number" || typeof value.threadId !== "string" || typeof value.messageId !== "string") return undefined;
	return value as unknown as WakeWatch;
}

function parseJsonHeaderSignature(secret: string, header: string, prefix: string | undefined, body: Uint8Array, received: string | undefined): boolean {
	if (received === undefined) return false;
	const value = received.trim();
	const expectedPrefix = prefix ?? "sha256=";
	if (expectedPrefix !== "" && !value.toLowerCase().startsWith(expectedPrefix.toLowerCase())) return false;
	const candidate = value.slice(expectedPrefix.length).toLowerCase();
	if (!/^[0-9a-f]+$/.test(candidate)) return false;
	const expected = createHmac("sha256", secret).update(body).digest("hex");
	return candidate.length === expected.length && timingSafeEqual(Buffer.from(candidate), Buffer.from(expected));
}

export class Automations {
	readonly #bridge: Bridge;
	readonly #harness: () => Harness;
	readonly #env: ExecutionEnv;
	readonly #context: Context;
	readonly #log: Logger;
	readonly #pollMs: number;
	readonly #task: AutomationRunTask;
	#installed = false;
	#extension: Extension | undefined;
	#closed = false;
	#timer: NodeJS.Timeout | undefined;
	#loading: Promise<void> | undefined;
	#ticking: Promise<void> | undefined;
	#metaConversationId: number | undefined;
	#scheduleStates: Record<string, number> = {};
	readonly #watches = new Map<string, AbortController>();

	constructor(bridge: Bridge, harness: () => Harness, env: ExecutionEnv, log: Logger) {
		this.#bridge = bridge;
		this.#harness = harness;
		this.#env = env;
		this.#context = bridge.config.context ?? BACKGROUND_CONTEXT;
		this.#log = log;
		this.#pollMs = bridge.config.automationPollMs ?? 5_000;
		this.#task = defineTask<AutomationTaskInput, AutomationCheckpoint, AutomationTaskResult>({
			name: AUTOMATION_TASK_NAME,
			version: 1,
			initial: (input) => ({
				phase: "step",
				step: input.definition.start,
				occurrence: 0,
				attempt: 0,
				state: input.initialState,
				stateVersion: input.initialStateVersion,
				previous: null,
				model: null,
				wait: null,
				result: null,
			}),
			phases: {
				step: (task, runtime, context) => this.#stepPhase(task, runtime, context),
				wake: (task, runtime, context) => this.#wakePhase(task, runtime, context),
				awaitWake: (task, runtime, context) => this.#awaitWakePhase(task, runtime, context),
				wait: (task, runtime, context) => this.#waitPhase(task, runtime, context),
				afterWait: (task, runtime, context) => this.#afterWaitPhase(task, runtime, context),
			},
			abort: (task, runtime, context) => this.#abortPhase(task, runtime, context),
		});
	}

	/** The extension to install on the Harness's registry (`T3Attachment.automations`): task definition and tools. */
	extension(): Extension {
		if (!this.#installed) {
			this.#installed = true;
			this.#start();
		}
		const folder = this.#bridge.config.workflowsDir ?? "(workflowsDir is not configured)";
		const help = `Deterministic automations live in ${folder}: each automation is a folder with automation.json and its codemode or bash step files. A manifest names the automation, its project and start step, and its steps (tool "codemode" with source/file, or "bash" with command/file) and optional triggers (every, daily, webhook). A step returns one JSON object: state (durable state), wake ({ prompt, threadId?, project?, title?, await?, model?, mode? } — the only way a model call starts), wait ({ signal?, timeout? }), next (step name), or skip; extra keys pass as previous to the next step. Codemode steps see input, state, previous, model, wait, trigger, runId, automation, step, occurrence and tools.bash/read/write/listDir; bash steps get CLAW_AUTOMATION_* env vars and print one JSON object on stdout. Use automation_list, automation_run, automation_show, automation_list_runs, automation_cancel, automation_signal and automation_hooks to inspect and operate runs.`;
		this.#extension ??= defineExtension({
			name: "t3-automations",
			tasks: [this.#task],
			tools: this.#tools(),
			sections: [section("automations", () => help, { tag: false })],
		});
		return this.#extension;
	}

	/** Stop the schedule timer and watchers. Watches stay in storage, so the next bridge start picks them up again. */
	async close(): Promise<void> {
		this.#closed = true;
		if (this.#timer !== undefined) clearInterval(this.#timer);
		this.#timer = undefined;
		for (const controller of this.#watches.values()) controller.abort();
		this.#watches.clear();
	}

	#start(): void {
		if (this.#timer !== undefined || this.#closed) return;
		this.#timer = setInterval(() => void this.#tick().catch((error: unknown) => this.#log.warn("automation schedule tick failed", { error: errorText(error) })), this.#pollMs);
		this.#timer.unref();
		void this.#load().catch((error: unknown) => this.#log.warn("automations could not load", { error: errorText(error) }));
	}

	async #load(): Promise<void> {
		if (this.#loading === undefined) {
			const loading = (async () => {
				const [meta, schedule, watches, runs] = await Promise.all([
					this.#harness().snapshot(MetaDoc, this.#context),
					this.#harness().snapshot(ScheduleDoc, this.#context),
					this.#harness().snapshot(WatchesDoc, this.#context),
					this.#harness().snapshot(RunsDoc, this.#context),
				]);
				this.#metaConversationId = meta?.conversationId;
				if (plainObject(schedule?.states)) this.#scheduleStates = schedule.states as Record<string, number>;
				await this.#reconcileRuns((runs?.runs as unknown as AutomationRunRecord[] | undefined) ?? []);
				for (const raw of watches?.watches ?? []) {
					const watch = wakeWatch(raw);
					if (watch !== undefined) this.#startWatcher(watch);
				}
			})();
			// A transient first snapshot failure must not poison every later call forever.
			let wrapped: Promise<void>;
			wrapped = loading.catch((error: unknown) => {
				if (this.#loading === wrapped) this.#loading = undefined;
				throw error;
			});
			this.#loading = wrapped;
		}
		await this.#loading;
	}

	/** Framework faulting/restart-limit can end a task without a phase commit; make the run record match the terminal
	 * task outcome, so show/cancel/list never report a stale running/waiting status. */
	async #reconcileRuns(runs: readonly AutomationRunRecord[]): Promise<void> {
		const stale: { readonly run: AutomationRunRecord; readonly status: AutomationRunStatus; readonly error: string | null; readonly output: JsonValue | null }[] = [];
		for (const run of runs) {
			if (!["pending", "running", "waiting"].includes(run.status)) continue;
			const task = await this.#harness().getTask(run.taskId as unknown as TaskId, this.#context).catch(() => undefined);
			if (task === undefined) {
				stale.push({ run, status: "failed", error: "the run task no longer exists", output: null });
				continue;
			}
			const state = task.state as unknown as Readonly<Record<string, unknown>>;
			if (state.status === "terminal") {
				const outcome = plainObject(state.outcome) ? state.outcome : undefined;
				const outcomeStatus = typeof outcome?.status === "string" ? outcome.status : "failed";
				if (outcomeStatus === "completed") {
					const result = plainObject(outcome?.result) ? outcome.result : undefined;
					const skipped = result?.status === "skipped";
					stale.push({ run, status: skipped ? "skipped" : "completed", error: null, output: (result?.output ?? null) as JsonValue | null });
				} else if (outcomeStatus === "aborted") {
					stale.push({ run, status: "aborted", error: null, output: null });
				} else {
					const error = plainObject(outcome?.error) && typeof outcome.error.message === "string" ? outcome.error.message : typeof outcome?.reason === "string" ? outcome.reason : outcomeStatus;
					stale.push({ run, status: "failed", error, output: null });
				}
			} else if (state.status === "orphaned" || state.status === "faulted") {
				const reason = typeof state.reason === "string" ? state.reason : state.status;
				stale.push({ run, status: "failed", error: `task ended ${state.status}: ${reason}`, output: null });
			}
		}
		if (stale.length === 0) return;
		await this.#harness().commit(async (tx) => {
			await this.#updateRunDocForReconcile(tx, stale);
		}, this.#context).catch((error: unknown) => this.#log.warn("could not reconcile automation run records", { error: errorText(error) }));
	}

	async #updateRunDocForReconcile(tx: Tx, stale: readonly { readonly run: AutomationRunRecord; readonly status: AutomationRunStatus; readonly error: string | null; readonly output: JsonValue | null }[]): Promise<void> {
		const doc = await tx.doc(RunsDoc);
		for (const change of stale) {
			const run = (doc.runs as unknown as AutomationRunRecord[]).find((candidate) => candidate.runId === change.run.runId);
			if (run === undefined) continue;
			run.status = change.status;
			run.error = change.error;
			run.output = change.output;
			run.currentStep = null;
			run.waiting = null;
			run.updatedAt = Date.now();
		}
	}

	#requireInstalled(): void {
		if (!this.#installed) throw new AutomationError("Automations are not installed: install T3Attachment.automations() on the Harness's registry.");
	}

	async #ensureConversation(): Promise<number> {
		await this.#load();
		if (this.#metaConversationId !== undefined) {
			const existing = await this.#harness().conversation(this.#metaConversationId as never, this.#context);
			if (existing !== undefined) return this.#metaConversationId;
		}
		let id = this.#metaConversationId;
		await this.#harness().commit(async (tx) => {
			const meta = await tx.doc(MetaDoc);
			if (meta.conversationId !== undefined) {
				id = meta.conversationId;
				return;
			}
			const conversation = await tx.createConversation({ ownership: { kind: "ownerless" } });
			await configure(tx, conversation.id, { cwd: this.#env.cwd });
			meta.conversationId = conversation.id;
			id = conversation.id;
		}, this.#context);
		this.#metaConversationId = id;
		if (id === undefined) throw new AutomationError("could not create the internal automation conversation");
		return id;
	}

	/** Resolve a manifest's project or folder name to a registered project (for new-thread wakes) and a folder (for steps). */
	#projectOf(name: string | undefined): { readonly project: { readonly id: string; readonly cwd: string } } | undefined {
		if (name === undefined) return undefined;
		const projects = this.#bridge.config.registry.list();
		const byId = projects.find((project) => project.id === name);
		if (byId !== undefined) return { project: { id: byId.id, cwd: byId.cwd } };
		const byFolder = projects.find((project) => project.cwd === name);
		if (byFolder !== undefined) return { project: { id: byFolder.id, cwd: byFolder.cwd } };
		return undefined;
	}

	#baseCwd(definition: LoadedAutomation): string {
		if (definition.cwd !== undefined) return definition.cwd;
		const project = this.#projectOf(definition.project);
		if (project !== undefined) return project.project.cwd;
		if (definition.project !== undefined) {
			if (definition.project.startsWith("/")) return definition.project;
			throw new AutomationError(`project ${JSON.stringify(definition.project)} is not registered`);
		}
		return this.#env.cwd;
	}

	#stepCwd(definition: LoadedAutomation, step: AutomationStep): string {
		const base = this.#baseCwd(definition);
		if (step.cwd === undefined) return base;
		if (step.cwd.startsWith("/")) return step.cwd;
		return `${base.replace(/\/+$/, "")}/${step.cwd}`;
	}

	async #definitions(): Promise<LoadedAutomations> {
		return loadAutomations(this.#env, this.#bridge.config.workflowsDir, this.#context);
	}

	async #snapshotState(automation: string): Promise<{ readonly state: JsonValue; readonly version: number }> {
		const stored = await this.#harness().snapshot(StateDoc, automation, this.#context);
		return { state: stored?.state ?? null, version: stored?.version ?? 0 };
	}

	async #updateRun(tx: Tx, runId: string, change: (run: AutomationRunRecord) => void): Promise<void> {
		const doc = await tx.doc(RunsDoc);
		const run = (doc.runs as unknown as AutomationRunRecord[]).find((candidate) => candidate.runId === runId);
		if (run === undefined) return;
		change(run);
		run.updatedAt = Date.now();
	}

	#appendRunStep(tx: Tx, runId: string, record: Record<string, JsonValue>): Promise<void> {
		return this.#updateRun(tx, runId, (run) => {
			run.steps = [...run.steps.slice(-99), record];
			run.currentStep = typeof record.name === "string" ? record.name : run.currentStep;
		});
	}

	async #setScheduleTx(tx: Tx, key: string, last: number): Promise<void> {
		const doc = await tx.doc(ScheduleDoc);
		const states = plainObject(doc.states) ? (doc.states as unknown as Record<string, number>) : {};
		states[key] = last;
		doc.states = states as unknown as JsonValue;
	}

	async #createRun(
		definition: LoadedAutomation,
		trigger: AutomationTriggerValue,
		options: { readonly runId?: string; readonly scheduleUpdate?: { readonly key: string; readonly last: number }; readonly extraCommit?: (tx: Tx) => Promise<void> } = {},
	): Promise<AutomationRunRecord> {
		this.#requireInstalled();
		const conversationId = await this.#ensureConversation();
		const initial = await this.#snapshotState(definition.name);
		const runId = options.runId ?? randomUUID();
		const input: AutomationTaskInput = {
			automation: definition.name,
			runId,
			definition: jsonClone(definition as never) as unknown as LoadedAutomation,
			trigger,
			initialState: initial.state,
			initialStateVersion: initial.version,
		};
		let record: AutomationRunRecord | undefined;
		await this.#harness().commit(async (tx) => {
			const runs = await tx.doc(RunsDoc);
			const existing = (runs.runs as unknown as AutomationRunRecord[]).find((run) => run.runId === runId);
			// Copy the record out of the transaction overlay: a reference into tx.doc is settled once the commit ends,
			// and returning it would throw "Cannot use a settled overlay" on an idempotent retry of an existing run.
			if (existing !== undefined) record = jsonClone(existing as never) as unknown as AutomationRunRecord;
			if (options.scheduleUpdate !== undefined) await this.#setScheduleTx(tx, options.scheduleUpdate.key, options.scheduleUpdate.last);
			if (existing !== undefined) return await options.extraCommit?.(tx);
			const taskId = await tx.createTask(this.#task, input, { ownership: { kind: "conversation" }, conversationId: conversationId as never, background: true });
			const now = Date.now();
			record = {
				automation: definition.name,
				runId,
				taskId,
				trigger: trigger as unknown as JsonValue,
				status: "pending",
				currentStep: null,
				steps: [],
				createdAt: now,
				updatedAt: now,
				threadId: null,
				waiting: null,
				output: null,
				error: null,
			};
			runs.runs = [...(runs.runs as unknown as AutomationRunRecord[]).slice(-(RUN_KEEP - 1)), record] as unknown as JsonValue[];
			await options.extraCommit?.(tx);
		}, this.#context);
		if (record === undefined) throw new AutomationError("the run record was not written");
		if (options.scheduleUpdate !== undefined) {
			this.#scheduleStates[options.scheduleUpdate.key] = options.scheduleUpdate.last;
			// Keep ScheduleDoc's memory copy in step with the commit's object; subsequent ticks use the map above.
		}
		return record;
	}

	/** List the definitions in the workflows folder, their summaries and any file errors. */
	async listDefinitions(): Promise<{ directory: string | undefined; automations: Record<string, unknown>[]; errors: { file: string; error: string }[] }> {
		const loaded = await this.#definitions();
		return { directory: loaded.directory, automations: loaded.automations.map(definitionSummary), errors: [...loaded.errors] };
	}

	async #definition(name: string): Promise<LoadedAutomation> {
		const loaded = await this.#definitions();
		const definition = loaded.automations.find((candidate) => candidate.name === name);
		if (definition === undefined) {
			const own = loaded.errors.filter((error) => error.file.startsWith(`${name}/`)).map((error) => error.error).join("; ");
			throw new AutomationError(`No automation named ${JSON.stringify(name)}${own === "" ? "" : `: ${own}`}`);
		}
		return definition;
	}

	/** Start a manual run with optional JSON input. A `key` makes the run idempotent across retries/replays. */
	async run(name: string, input: JsonValue = null, key?: string): Promise<AutomationRunRecord> {
		this.#requireInstalled();
		const definition = await this.#definition(name);
		const runId = key === undefined || key === "" ? undefined : deterministicId("run", `manual:${name}:${key}`);
		return this.#createRun(definition, { type: "manual", payload: input }, { ...(runId === undefined ? {} : { runId }) });
	}

	async show(runId: string): Promise<AutomationRunRecord> {
		await this.#load();
		const doc = await this.#harness().snapshot(RunsDoc, this.#context);
		const record = (doc?.runs as unknown as AutomationRunRecord[] | undefined)?.find((run) => run.runId === runId);
		if (record === undefined) throw new AutomationError(`No automation run ${runId}`);
		return record;
	}

	async listRuns(limit = 50): Promise<AutomationRunRecord[]> {
		await this.#load();
		const doc = await this.#harness().snapshot(RunsDoc, this.#context);
		const runs = (doc?.runs as unknown as AutomationRunRecord[] | undefined) ?? [];
		return runs.slice(-Math.max(1, Math.min(limit, RUN_KEEP))).toReversed();
	}

	/** Cancel a run: aborts its pi-durable task and any model thread it woke; waits for the task to settle. */
	async cancel(runId: string): Promise<{ readonly runId: string; readonly status: string }> {
		const run = await this.show(runId);
		if (["completed", "skipped", "failed", "aborted"].includes(run.status)) return { runId, status: run.status };
		const result = await this.#harness().abortTask(run.taskId as unknown as TaskId, this.#context);
		if (result === "marked") await this.#harness().waitForTask(run.taskId as unknown as TaskId, this.#context).catch(() => undefined);
		const updated = await this.show(runId);
		return { runId, status: updated.status };
	}

	/** Deliver a value to a run waiting for a signal of this name. */
	async signal(runId: string, waitName: string, value: JsonValue = null): Promise<{ readonly status: string }> {
		const run = await this.show(runId);
		const waiting = plainObject(run.waiting) ? run.waiting : undefined;
		if (waiting === undefined || waiting.type !== "wait" || waiting.name !== waitName || typeof waiting.key !== "string") {
			throw new AutomationError(`Run ${runId} is not waiting for signal ${JSON.stringify(waitName)}`);
		}
		const result = await this.#harness().signal(run.taskId as unknown as TaskId, WaitSignal, waiting.key as string, { value }, this.#context);
		return { status: result };
	}

	/** The webhook endpoints of definitions (all, or one automation's), with their secret paths. */
	async hooks(name?: string): Promise<{ automation: string; hook: string; path: string; url: string | null }[]> {
		const loaded = await this.#definitions();
		const endpoints: { automation: string; hook: string; path: string; url: string | null }[] = [];
		const origin = this.#bridge.config.webhookOrigin?.()?.replace(/\/+$/, "");
		for (const definition of loaded.automations) {
			if (name !== undefined && definition.name !== name) continue;
			for (const trigger of definition.triggers) {
				if (trigger.type !== "webhook") continue;
				const record = await this.#ensureHook(definition.name, trigger.name);
				const path = `${AUTOMATION_HOOK_ROUTE_PREFIX}/${encodeURIComponent(definition.name)}/${encodeURIComponent(trigger.name)}/${record.token}`;
				endpoints.push({ automation: definition.name, hook: trigger.name, path, url: origin === undefined || origin === "" ? null : `${origin}${path}` });
			}
		}
		return endpoints;
	}

	async #ensureHook(automation: string, hook: string): Promise<HookRecord> {
		const key = `${automation}:${hook}`;
		const stored = await this.#harness().snapshot(HookDoc, key, this.#context);
		const existing = hookRecord(stored?.hook);
		if (existing !== undefined) return existing;
		const fresh: HookRecord = { token: randomBytes(24).toString("base64url"), replayKeys: [] };
		let chosen: HookRecord | undefined;
		await this.#harness().commit(async (tx) => {
			const doc = await tx.doc(HookDoc, key, { hook: null });
			const current = hookRecord(doc.hook);
			if (current !== undefined) {
				chosen = current;
				return;
			}
			doc.hook = fresh as unknown as JsonValue;
			chosen = fresh;
		}, this.#context);
		if (chosen === undefined) throw new AutomationError("could not store the automation webhook token");
		return chosen;
	}

	/** One webhook delivery. The route answers 202 for accepted/duplicate, 404/401/409 for the refusals. Token check, signature, replay dedupe and the run creation happen in one commit: concurrent identical deliveries cannot both create a run or overwrite replay keys. */
	async triggerWebhook(request: AutomationWebhookRequest): Promise<AutomationWebhookResult> {
		this.#requireInstalled();
		const loaded = await this.#definitions();
		const definition = loaded.automations.find((candidate) => candidate.name === request.automation);
		if (definition === undefined) return { _tag: "not_found" };
		const trigger = definition.triggers.find((candidate) => candidate.type === "webhook" && candidate.name === request.hook);
		if (trigger === undefined || trigger.type !== "webhook") return { _tag: "not_found" };
		const key = `${request.automation}:${request.hook}`;
		const conversationId = await this.#ensureConversation();
		const initial = await this.#snapshotState(definition.name);
		const now = Date.now();
		const replayHeader = ["x-github-delivery", "idempotency-key", "x-idempotency-key", "webhook-id"].map((name) => request.headers[name]?.trim()).find((value) => value !== undefined && value !== "");
		const signatureHeader = trigger.secret === undefined ? undefined : (trigger.signatureHeader ?? "x-hub-signature-256").toLowerCase();
		const privateHeaders = new Set(["cookie", "authorization", "proxy-authorization", "x-api-key", "x-hub-signature", "x-hub-signature-256"]);
		if (signatureHeader !== undefined) privateHeaders.add(signatureHeader);
		const payloadHeaders = Object.fromEntries(Object.entries(request.headers).filter(([name]) => !privateHeaders.has(name.toLowerCase())));
		const runId = randomUUID();
		const input: AutomationTaskInput = {
			automation: definition.name,
			runId,
			definition: jsonClone(definition as never) as unknown as LoadedAutomation,
			trigger: { type: "webhook", payload: { method: request.method, path: request.path, query: request.query, headers: payloadHeaders, body: request.bodyText } as unknown as JsonValue },
			initialState: initial.state,
			initialStateVersion: initial.version,
		};
		let outcome: AutomationWebhookResult | undefined;
		await this.#harness().commit(async (tx) => {
			const hookDoc = await tx.doc(HookDoc, key, { hook: null });
			const hook = hookRecord(hookDoc.hook);
			if (hook === undefined || !sameSecret(request.token, hook.token)) {
				outcome = { _tag: "not_found" };
				return;
			}
			if (!definition.enabled) {
				outcome = { _tag: "disabled" };
				return;
			}
			if (trigger.secret !== undefined && !parseJsonHeaderSignature(trigger.secret, signatureHeader ?? "x-hub-signature-256", trigger.signaturePrefix, request.body, request.headers[signatureHeader ?? "x-hub-signature-256"])) {
				outcome = { _tag: "rejected_signature" };
				return;
			}
			const liveKeys = hook.replayKeys.filter((entry) => entry.expiresAt > now);
			if (replayHeader !== undefined && liveKeys.some((entry) => entry.key === replayHeader)) {
				outcome = { _tag: "accepted", deliveryId: randomUUID(), outcome: "duplicate" };
				return;
			}
			const updated: HookRecord = {
				token: hook.token,
				replayKeys: replayHeader === undefined ? liveKeys : [...liveKeys, { key: replayHeader, expiresAt: now + SIGNAL_TTL_MS }],
			};
			hookDoc.hook = updated as unknown as JsonValue;
			const taskId = await tx.createTask(this.#task, input, { ownership: { kind: "conversation" }, conversationId: conversationId as never, background: true });
			const record: AutomationRunRecord = {
				automation: definition.name,
				runId,
				taskId,
				trigger: input.trigger as unknown as JsonValue,
				status: "pending",
				currentStep: null,
				steps: [],
				createdAt: now,
				updatedAt: now,
				threadId: null,
				waiting: null,
				output: null,
				error: null,
			};
			const runs = await tx.doc(RunsDoc);
			runs.runs = [...(runs.runs as unknown as AutomationRunRecord[]).slice(-(RUN_KEEP - 1)), record] as unknown as JsonValue[];
			outcome = { _tag: "accepted", deliveryId: randomUUID(), outcome: "accepted" };
		}, this.#context);
		return outcome ?? { _tag: "not_found" };
	}

	// ---- schedule triggers ---------------------------------------------------------------------------------------

	async #tick(): Promise<void> {
		if (this.#closed || !this.#installed) return;
		if (this.#ticking !== undefined) return await this.#ticking;
		this.#ticking = (async () => {
			await this.#load();
			const loaded = await this.#definitions();
			const now = Date.now();
			for (const definition of loaded.automations) {
				if (!definition.enabled) continue;
				for (const trigger of definition.triggers) {
					if (trigger.type === "webhook") continue;
					const key = `${definition.name}:${triggerKey(trigger)}`;
					const last = this.#scheduleStates[key];
					if (last === undefined) {
						await this.#harness().commit(async (tx) => {
							await this.#setScheduleTx(tx, key, now);
						}, this.#context);
						this.#scheduleStates[key] = now;
						continue;
					}
					const due = nextTriggerDue(trigger, last);
					if (due === null || now < due) continue;
					let scheduledAt = due;
					if (trigger.type === "daily" && now - due > DAILY_GRACE_MS) {
						const current = currentDailySlot(trigger, now);
						if (current === null) {
							await this.#harness().commit(async (tx) => {
								await this.#setScheduleTx(tx, key, now);
							}, this.#context);
							this.#scheduleStates[key] = now;
							continue;
						}
						scheduledAt = current;
					}
					const runId = deterministicId("run", `schedule:${definition.name}:${triggerKey(trigger)}:${scheduledAt}`);
					await this.#createRun(
						definition,
						{ type: trigger.type, payload: { scheduledAt: new Date(scheduledAt).toISOString() } as unknown as JsonValue },
						{ runId, scheduleUpdate: { key, last: now } },
					).catch((error: unknown) => this.#log.warn("an automation schedule could not start its run", { automation: definition.name, error: errorText(error) }));
				}
			}
		})().finally(() => (this.#ticking = undefined));
		await this.#ticking;
	}

	// ---- task phases --------------------------------------------------------------------------------------------

	async #stepPhase(task: AutomationRunningTask, runtime: AutomationTaskRuntime, context: Context): Promise<void> {
		const checkpoint = task.state.checkpoint;
		const runId = task.input.runId;
		const definition = task.input.definition;
		const step = definition.steps.find((candidate: AutomationStep) => candidate.name === checkpoint.step);
		if (step === undefined) {
			await this.#fail(runtime, context, runId, `step ${JSON.stringify(checkpoint.step)} is not defined in this run's snapshot`, checkpoint);
			return;
		}
		const startedAt = Date.now();
		let raw: Record<string, JsonValue>;
		let parsed: StepResult;
		try {
			const script = {
				runId,
				automation: definition.name,
				step: step.name,
				occurrence: checkpoint.occurrence,
				trigger: task.input.trigger as unknown as JsonValue,
				input: task.input.trigger.payload,
				state: checkpoint.state,
				previous: checkpoint.previous,
				model: checkpoint.model,
				wait: checkpoint.wait,
				cwd: this.#stepCwd(definition, step),
			};
			raw = await runAutomationStep(step, script, this.#env, withAbortSignal(runtime.signal, context), runtime.signal);
			parsed = validateStepResult(raw, definition.steps, `automation ${definition.name} step ${step.name}`);
		} catch (error) {
			if (runtime.signal.aborted) return;
			const message = errorText(error);
			if (checkpoint.attempt < step.retries) {
				const until = runtime.now() + step.retryDelayMs;
				await runtime.commit(async (tx) => {
					await this.#appendRunStep(tx, runId, { name: step.name, occurrence: checkpoint.occurrence, attempt: checkpoint.attempt, status: "failed", startedAt, endedAt: Date.now(), error: message, retrying: true });
					await this.#updateRun(tx, runId, (run) => {
						run.status = "waiting";
						run.error = message;
						run.currentStep = step.name;
					});
					return {
						status: "sleeping",
						until,
						checkpoint: { ...checkpoint, phase: "step", attempt: checkpoint.attempt + 1 },
					};
				}, context);
				return;
			}
			await this.#fail(runtime, context, runId, message, checkpoint, { name: step.name, occurrence: checkpoint.occurrence, attempt: checkpoint.attempt, startedAt, endedAt: Date.now(), status: "failed", error: message });
			return;
		}
		const completedAt = Date.now();
		await runtime.commit(async (tx) => {
			let version = checkpoint.stateVersion;
			if (parsed.state !== undefined) {
				const doc = await tx.doc(StateDoc, definition.name, { state: checkpoint.state, version: checkpoint.stateVersion });
				const docVersion = doc.version ?? 0;
				if (docVersion !== checkpoint.stateVersion) {
					const conflict = `state changed by another run (expected version ${checkpoint.stateVersion}, found ${docVersion})`;
					await this.#appendRunStep(tx, runId, { name: step.name, occurrence: checkpoint.occurrence, attempt: checkpoint.attempt, status: "failed", startedAt, endedAt: completedAt, result: raw, error: conflict });
					await this.#updateRun(tx, runId, (run) => {
						run.status = "failed";
						run.currentStep = null;
						run.waiting = null;
						run.error = conflict;
					});
					return { status: "terminal", outcome: { status: "failed", error: { message: conflict } } };
				}
				doc.state = parsed.state;
				doc.version = docVersion + 1;
				version = doc.version;
			}
			const nextState = parsed.state === undefined ? checkpoint.state : parsed.state;
			await this.#appendRunStep(tx, runId, { name: step.name, occurrence: checkpoint.occurrence, attempt: checkpoint.attempt, status: "completed", startedAt, endedAt: completedAt, result: raw });
			if (parsed.skip !== undefined) {
				await this.#updateRun(tx, runId, (run) => {
					run.status = "skipped";
					run.currentStep = null;
					run.error = null;
					run.output = raw as unknown as JsonValue;
				});
				return { status: "terminal", outcome: { status: "completed", result: { status: "skipped", reason: parsed.skip! } } };
			}
			if (parsed.wake !== undefined) {
				await this.#updateRun(tx, runId, (run) => {
					run.status = "running";
					run.currentStep = step.name;
					run.error = null;
				});
				return {
					status: "running",
					checkpoint: { ...checkpoint, phase: "wake", state: nextState, stateVersion: version, previous: raw as unknown as JsonValue, result: raw as unknown as JsonValue, model: null, wait: null, attempt: 0 },
				};
			}
			if (parsed.wait !== undefined) {
				await this.#updateRun(tx, runId, (run) => {
					run.status = "running";
					run.currentStep = step.name;
					run.error = null;
				});
				return {
					status: "running",
					checkpoint: { ...checkpoint, phase: "wait", state: nextState, stateVersion: version, previous: raw as unknown as JsonValue, result: raw as unknown as JsonValue, model: null, wait: null, attempt: 0 },
				};
			}
			if (parsed.next !== undefined) {
				await this.#updateRun(tx, runId, (run) => {
					run.status = "running";
					run.currentStep = parsed.next!;
					run.error = null;
				});
				return {
					status: "running",
					checkpoint: {
						phase: "step",
						step: parsed.next,
						occurrence: checkpoint.occurrence + 1,
						attempt: 0,
						state: nextState,
						stateVersion: version,
						previous: raw as unknown as JsonValue,
						model: null,
						wait: null,
						result: null,
						...(checkpoint.wake === undefined ? {} : { wake: checkpoint.wake }),
					},
				};
			}
			await this.#updateRun(tx, runId, (run) => {
				run.status = "completed";
				run.currentStep = null;
				run.error = null;
				run.output = raw as unknown as JsonValue;
			});
			return { status: "terminal", outcome: { status: "completed", result: { status: "completed", output: raw as unknown as JsonValue } } };
		}, context);
	}

	async #wakePhase(task: AutomationRunningTask, runtime: AutomationTaskRuntime, context: Context): Promise<void> {
		const checkpoint = task.state.checkpoint;
		const runId = task.input.runId;
		const definition = task.input.definition;
		let result: StepResult;
		try {
			result = validateStepResult(checkpoint.result, definition.steps, `automation ${definition.name}`);
		} catch (error) {
			await this.#fail(runtime, context, runId, errorText(error), checkpoint);
			return;
		}
		const wake = result.wake;
		if (wake === undefined) {
			await this.#fail(runtime, context, runId, "wake phase has no wake request", checkpoint);
			return;
		}
		let dispatched: { readonly threadId: string; readonly messageId: string };
		try {
			dispatched = await this.#dispatchWake({ runId, definition, checkpoint, wake });
		} catch (error) {
			if (runtime.signal.aborted) return;
			await this.#fail(runtime, context, runId, errorText(error), checkpoint);
			return;
		}
		if (wake.await === true) {
			const key = `wake:${runId}:${checkpoint.step}:${checkpoint.occurrence}`;
			await this.#addWatch({ key, taskId: runtime.taskId, threadId: dispatched.threadId, messageId: dispatched.messageId });
			await runtime.commit(async (tx) => {
				await this.#updateRun(tx, runId, (run) => {
					run.status = "waiting";
					run.threadId = dispatched.threadId;
					run.currentStep = checkpoint.step;
					run.waiting = { type: "wake", threadId: dispatched.threadId, messageId: dispatched.messageId, step: checkpoint.step, occurrence: checkpoint.occurrence } as unknown as JsonValue;
					run.error = null;
				});
				return {
					status: "sleeping",
					signals: [WakeSignal.key(key)],
					checkpoint: {
						...checkpoint,
						phase: "awaitWake",
						state: checkpoint.state,
						previous: checkpoint.previous,
						result: checkpoint.result,
						model: null,
						wait: null,
						wake: { key, threadId: dispatched.threadId, messageId: dispatched.messageId },
					},
				};
			}, context);
			return;
		}
		await this.#continue(runtime, context, runId, definition, { ...checkpoint, wake: { threadId: dispatched.threadId, messageId: dispatched.messageId } }, result, null, checkpoint.wait);
	}

	async #continue(
		runtime: AutomationTaskRuntime,
		context: Context,
		runId: string,
		definition: LoadedAutomation,
		checkpoint: AutomationCheckpoint,
		result: StepResult,
		model: JsonValue,
		wait: JsonValue,
		waitHandled = false,
	): Promise<void> {
		if (!waitHandled && result.wait !== undefined) {
			await runtime.commit(async (tx) => {
				await this.#updateRun(tx, runId, (run) => {
					run.status = "running";
					run.currentStep = checkpoint.step;
					run.waiting = null;
					run.error = null;
					if (checkpoint.wake !== undefined) run.threadId = checkpoint.wake.threadId;
				});
				return {
					status: "running",
					checkpoint: { ...checkpoint, phase: "wait", state: checkpoint.state, stateVersion: checkpoint.stateVersion, previous: checkpoint.previous, result: checkpoint.result, model, wait: null },
				};
			}, context);
			return;
		}
		if (result.next !== undefined) {
			if (!definition.steps.some((step) => step.name === result.next)) {
				await this.#fail(runtime, context, runId, `next names no step: ${JSON.stringify(result.next)}`, checkpoint);
				return;
			}
			await runtime.commit(async (tx) => {
				await this.#updateRun(tx, runId, (run) => {
					run.status = "running";
					run.currentStep = result.next!;
					run.waiting = null;
					run.error = null;
					if (checkpoint.wake !== undefined) run.threadId = checkpoint.wake.threadId;
				});
				return {
					status: "running",
					checkpoint: {
						phase: "step",
						step: result.next!,
						occurrence: checkpoint.occurrence + 1,
						attempt: 0,
						state: checkpoint.state,
						stateVersion: checkpoint.stateVersion,
						previous: checkpoint.previous,
						model,
						wait,
						result: null,
						...(checkpoint.wake === undefined ? {} : { wake: checkpoint.wake }),
					},
				};
			}, context);
			return;
		}
		const output = checkpoint.result as JsonValue;
		await runtime.commit(async (tx) => {
			await this.#updateRun(tx, runId, (run) => {
				run.status = "completed";
				run.currentStep = null;
				run.waiting = null;
				run.error = null;
				if (checkpoint.wake !== undefined) run.threadId = checkpoint.wake.threadId;
				run.output = output;
			});
			return { status: "terminal", outcome: { status: "completed", result: { status: "completed", output } } };
		}, context);
	}

	async #awaitWakePhase(task: AutomationRunningTask, runtime: AutomationTaskRuntime, context: Context): Promise<void> {
		const checkpoint = task.state.checkpoint;
		const runId = task.input.runId;
		const definition = task.input.definition;
		const wake = checkpoint.wake;
		if (wake === undefined || wake.key === undefined) {
			await this.#fail(runtime, context, runId, "await wake has no wake signal key", checkpoint);
			return;
		}
		const signal = await runtime.readSignal(WakeSignal, wake.key, context);
		const model: JsonValue = signal?.kind === "value" ? (signal.value as unknown as JsonValue) : { status: "lost", threadId: wake.threadId, messageId: wake.messageId } as unknown as JsonValue;
		let result: StepResult;
		try {
			result = validateStepResult(checkpoint.result, definition.steps, `automation ${definition.name}`);
		} catch (error) {
			await this.#fail(runtime, context, runId, errorText(error), checkpoint);
			return;
		}
		await this.#continue(runtime, context, runId, definition, { ...checkpoint, state: checkpoint.state, previous: checkpoint.previous, result: checkpoint.result }, result, model, null);
	}

	async #waitPhase(task: AutomationRunningTask, runtime: AutomationTaskRuntime, context: Context): Promise<void> {
		const checkpoint = task.state.checkpoint;
		const runId = task.input.runId;
		const definition = task.input.definition;
		let result: StepResult;
		try {
			result = validateStepResult(checkpoint.result, definition.steps, `automation ${definition.name}`);
		} catch (error) {
			await this.#fail(runtime, context, runId, errorText(error), checkpoint);
			return;
		}
		const wait = result.wait;
		if (wait === undefined) {
			await this.#fail(runtime, context, runId, "wait phase has no wait request", checkpoint);
			return;
		}
		const name = wait.signal ?? "timer";
		const key = wait.signal === undefined ? undefined : `wait:${runId}:${checkpoint.step}:${checkpoint.occurrence}:${wait.signal}`;
		const timeoutMs = wait.timeout;
		const until = timeoutMs === undefined ? undefined : runtime.now() + timeoutMs;
		const waitState = { name, ...(key === undefined ? {} : { key }), ...(timeoutMs === undefined ? {} : { timeoutMs }) };
		await runtime.commit(async (tx) => {
			await this.#updateRun(tx, runId, (run) => {
				run.status = "waiting";
				run.currentStep = checkpoint.step;
				run.waiting = { type: "wait", name, ...(key === undefined ? {} : { key }), ...(timeoutMs === undefined ? {} : { timeoutMs }) } as unknown as JsonValue;
			});
			const signals = key === undefined ? undefined : [WaitSignal.key(key)];
			return {
				status: "sleeping",
				...(signals === undefined ? {} : { signals }),
				...(until === undefined ? {} : { until }),
				checkpoint: { ...checkpoint, phase: "afterWait", state: checkpoint.state, previous: checkpoint.previous, result: checkpoint.result, model: checkpoint.model, wait: null, waitState },
			} as NextTaskState<AutomationCheckpoint, AutomationTaskResult>;
		}, context);
	}

	async #afterWaitPhase(task: AutomationRunningTask, runtime: AutomationTaskRuntime, context: Context): Promise<void> {
		const checkpoint = task.state.checkpoint;
		const runId = task.input.runId;
		const definition = task.input.definition;
		const waitState = checkpoint.waitState;
		let waitResult: JsonValue = { status: "timed_out" } as unknown as JsonValue;
		if (waitState?.key !== undefined) {
			const signal = await runtime.readSignal(WaitSignal, waitState.key, context);
			if (signal?.kind === "value") {
				waitResult = { status: "signal", name: waitState.name, value: (signal.value as { value: JsonValue }).value } as unknown as JsonValue;
			} else {
				waitResult = { status: "timed_out", name: waitState.name } as unknown as JsonValue;
			}
		}
		let result: StepResult;
		try {
			result = validateStepResult(checkpoint.result, definition.steps, `automation ${definition.name}`);
		} catch (error) {
			await this.#fail(runtime, context, runId, errorText(error), checkpoint);
			return;
		}
		await this.#continue(runtime, context, runId, definition, checkpoint, result, checkpoint.model, waitResult, true);
	}

	async #fail(
		runtime: AutomationTaskRuntime,
		context: Context,
		runId: string,
		message: string,
		checkpoint: AutomationCheckpoint,
		step?: Record<string, JsonValue>,
	): Promise<void> {
		await runtime.commit(async (tx) => {
			if (step !== undefined) await this.#appendRunStep(tx, runId, step);
			await this.#updateRun(tx, runId, (run) => {
				run.status = "failed";
				run.currentStep = null;
				run.waiting = null;
				run.error = message;
			});
			return { status: "terminal", outcome: { status: "failed", error: { message, detail: { step: checkpoint.step } as unknown as JsonValue } } };
		}, context);
	}

	async #abortPhase(task: AutomationRunningTask, runtime: AutomationTaskRuntime, context: Context): Promise<void> {
		const checkpoint = task.state.checkpoint;
		const threadId = checkpoint.wake?.threadId;
		if (threadId !== undefined) {
			await this.#bridge.loaded().catch(() => {});
			if (this.#bridge.hasThread(threadId)) {
				try {
					const projection = (await this.#bridge.projection(threadId)).projection;
					const active = projection.runs.some((run) => !["completed", "failed", "interrupted", "cancelled", "rolled_back"].includes(run.status));
					if (active) await this.#bridge.interrupt(threadId, { by: "agent", reason: "Automation run cancelled" }, false);
				} catch (error) {
					this.#log.warn("automation cancel could not stop its model thread", { threadId, error: errorText(error) });
				}
			}
		}
		await runtime.commit(async (tx) => {
			await this.#updateRun(tx, task.input.runId, (run) => {
				run.status = "aborted";
				run.currentStep = null;
				run.waiting = null;
				run.error = null;
			});
			return { status: "terminal", outcome: { status: "aborted", reason: "cancelled" } };
		}, context);
	}

	// ---- waking the model ----------------------------------------------------------------------------------------

	async #dispatchWake(input: { readonly runId: string; readonly definition: LoadedAutomation; readonly checkpoint: AutomationCheckpoint; readonly wake: NonNullable<StepResult["wake"]> }): Promise<{ readonly threadId: string; readonly messageId: string }> {
		const { runId, definition, checkpoint, wake } = input;
		await this.#bridge.loaded();
		const origin: MessageOrigin = { kind: "automation", key: `automation:${definition.name}`, id: definition.name, name: definition.name };
		// Every run has its own message, command and new-thread identity; a second run of the same automation must not
		// collide with the first run's durable message dedupe or wake watcher.
		const base = `${runId}:${definition.name}:${checkpoint.step}:${checkpoint.occurrence}`;
		const messageId = deterministicId("automation-message", base);
		const commandId = deterministicId("automation-command", base);
		if (wake.threadId !== undefined) {
			await this.#bridge.sendMessage({
				threadId: wake.threadId,
				commandId,
				messageId,
				text: wake.prompt,
				mode: wake.mode ?? "queue",
				provenance: PROVENANCE,
				origin,
				automatic: true,
			});
			return { threadId: wake.threadId, messageId };
		}
		const projectInput = wake.project ?? definition.project;
		const project = projectInput === undefined ? undefined : this.#projectOf(projectInput);
		if (project === undefined) throw new AutomationError("a new-thread wake needs a registered project (wake.project or the manifest's project)");
		const defaultSelection = resolveProjectSettings(this.#bridge.config.settings.current(), ProjectId.make(project.project.id), null).settings.defaultModelSelection;
		const selection = wake.model === undefined ? defaultSelection : { model: wake.model };
		if (selection === undefined || selection === null) throw new AutomationError("a new-thread wake needs a model: set wake.model or the project's default model");
		const threadId = deterministicId("automation-thread", base);
		// A retry after a crash before the launch receipt: the empty thread this run made is taken over rather than
		// refused. A fresh wake creates it.
		const existing = this.#bridge.threadRecord(threadId);
		const launched = await this.#bridge.launchThread({
			commandId,
			threadId,
			projectId: project.project.id,
			title: wake.title ?? `${definition.name}: ${checkpoint.step}`,
			modelSelection: selection as never,
			workspaceStrategy: { type: "root" },
			initialMessage: { messageId, text: wake.prompt },
			provenance: PROVENANCE,
			origin,
			reuseExistingThread: existing !== undefined && existing.projectId === project.project.id && existing.createdBy === "agent",
		});
		return { threadId: launched, messageId };
	}

	async #addWatch(watch: WakeWatch): Promise<void> {
		await this.#harness().commit(async (tx) => {
			const doc = await tx.doc(WatchesDoc);
			const existing = (doc.watches as unknown as WakeWatch[]).find((candidate) => candidate.key === watch.key);
			if (existing === undefined) doc.watches = [...(doc.watches as unknown as WakeWatch[]), watch] as unknown as JsonValue[];
		}, this.#context);
		this.#startWatcher(watch);
	}

	#startWatcher(watch: WakeWatch): void {
		if (this.#watches.has(watch.key) || this.#closed) return;
		const controller = new AbortController();
		this.#watches.set(watch.key, controller);
		void this.#watch(watch, controller.signal)
			.catch((error: unknown) => {
				if (!controller.signal.aborted) this.#log.warn("an automation wake watcher failed", { key: watch.key, error: errorText(error) });
			})
			.finally(() => {
				if (this.#watches.get(watch.key) === controller) this.#watches.delete(watch.key);
			});
	}

	async #watch(watch: WakeWatch, signal: AbortSignal): Promise<void> {
		await this.#bridge.loaded();
		if (signal.aborted) return;
		if (!this.#bridge.hasThread(watch.threadId)) {
			await this.#deliverWake(watch, { status: "cancelled", threadId: watch.threadId, messageId: watch.messageId, error: "the thread no longer exists" });
			return;
		}
		const outcome = await this.#bridge.waitFor(watch.threadId, (projection) => {
			const runs = projection.runs.filter((run) => run.userMessageId === watch.messageId);
			const run = runs.find((candidate) => candidate.status !== "rolled_back") ?? runs[0];
			if (run === undefined) {
				const message = projection.messages.find((candidate) => candidate.id === watch.messageId);
				// Not projected yet, or queued without a run: keep waiting. A message that was absorbed as a steer has a
				// runId but no run of its own: that wake settled as steered, without its own answer.
				if (message === undefined || message.runId === null) return undefined;
				return { status: "steered", threadId: watch.threadId, messageId: watch.messageId } as unknown as JsonValue;
			}
			if (!["completed", "failed", "interrupted", "cancelled", "rolled_back"].includes(run.status)) return undefined;
			if (run.status === "completed") {
				const answer = projection.messages.findLast((message) => message.role === "assistant" && message.runId === run.id)?.text;
				return { status: "completed", threadId: watch.threadId, messageId: watch.messageId, ...(answer === undefined ? {} : { answer }) } as unknown as JsonValue;
			}
			const error = latestRootProviderFailure(run, projection.turnItems)?.message ?? null;
			return { status: run.status, threadId: watch.threadId, messageId: watch.messageId, ...(error === null ? {} : { error }) } as unknown as JsonValue;
		}, WATCH_TIMEOUT_MS, signal);
		if (signal.aborted) return;
		const result = outcome === undefined ? { status: "timed_out", threadId: watch.threadId, messageId: watch.messageId } as unknown as JsonValue : outcome;
		await this.#deliverWake(watch, result);
	}

	async #deliverWake(watch: WakeWatch, value: JsonValue): Promise<void> {
		let settled = false;
		for (let attempt = 0; attempt < 5; attempt += 1) {
			try {
				const result = await this.#harness().signal(watch.taskId as unknown as TaskId, WakeSignal, watch.key, value as never, this.#context);
				if (result === "delivered" || result === "duplicate" || result === "closed" || result === "not_found") {
					settled = true;
					break;
				}
				this.#log.warn("the automation wake signal was not accepted; the watch stays for a retry", { key: watch.key, result });
			} catch (error) {
				this.#log.warn("could not signal an automation run when its wake settled; the watch stays for a retry", { key: watch.key, error: errorText(error) });
			}
			if (attempt < 4) await new Promise<void>((resolve) => { const timer = setTimeout(resolve, 1_000); timer.unref?.(); });
		}
		if (!settled) {
			this.#log.warn("an automation wake result could not be delivered; its watch is kept for the next bridge start", { key: watch.key });
			return;
		}
		await this.#harness().commit(async (tx) => {
			const doc = await tx.doc(WatchesDoc);
			doc.watches = (doc.watches as unknown as WakeWatch[]).filter((candidate) => candidate.key !== watch.key) as unknown as JsonValue[];
		}, this.#context).catch((error: unknown) => this.#log.warn("could not remove a delivered automation wake watch", { key: watch.key, error: errorText(error) }));
	}

	// ---- tools ---------------------------------------------------------------------------------------------------

	#tools() {
		const api = async (value: unknown, isError = false) => {
			const text = JSON.stringify(value);
			return { output: [{ type: "text" as const, text }], ...(isError ? { isError: true } : { structuredOutput: value as never }) };
		};
		const call = async <T>(work: () => Promise<T>, map: (value: T) => unknown = (value) => value) => {
			try {
				return api(map(await work()));
			} catch (error) {
				return api({ error: errorText(error) }, true);
			}
		};
		return [
			defineTool({
				name: "automation_list",
				description: "List the automations defined in the workflows folder, with their triggers, steps and any file errors. Automations are manifests and codemode/bash step files in that folder; edit them with the file tools.",
				parameters: object({}),
				structuredOutputSchema: jsonAny(),
				callers: ["model", "tools"],
				replay: "safe",
				execute: () => call(() => this.listDefinitions()),
			}),
			defineTool({
				name: "automation_run",
				description: "Start an automation now with optional JSON input. Returns the run id; a key makes retries idempotent. The run is durable and runs its deterministic steps; its result decides whether and where to wake the model.",
				parameters: object({ name: str({ description: "The automation's name" }), input: opt(jsonAny()), key: opt(str({ description: "Idempotency key" })) }),
				structuredOutputSchema: jsonAny(),
				callers: ["model", "tools"],
				replay: "safe",
				execute: async (args, toolApi, _context) => {
					const input = args as { name: string; input?: JsonValue; key?: string };
					const key = input.key === undefined || input.key === "" ? `tool:${String(toolApi.taskId)}:${toolApi.callId}` : input.key;
					return call(() => this.run(input.name, input.input ?? null, key), (run) => ({ runId: run.runId, automation: run.automation, status: run.status }));
				},
			}),
			defineTool({
				name: "automation_show",
				description: "Read one automation run: its current step, recorded step results, status, waiting wake/wait, thread and error.",
				parameters: object({ runId: str() }),
				structuredOutputSchema: jsonAny(),
				callers: ["model", "tools"],
				replay: "safe",
				execute: (args) => call(() => this.show((args as { runId: string }).runId)),
			}),
			defineTool({
				name: "automation_list_runs",
				description: "List recent automation runs, newest first.",
				parameters: object({ limit: opt(num({ minimum: 1, maximum: RUN_KEEP, description: "How many runs (default 50)" })) }),
				structuredOutputSchema: jsonAny(),
				callers: ["model", "tools"],
				replay: "safe",
				execute: (args) => call(() => this.listRuns((args as { limit?: number }).limit ?? 50)),
			}),
			defineTool({
				name: "automation_cancel",
				description: "Cancel an automation run: stops its active deterministic step and any model thread it woke.",
				parameters: object({ runId: str() }),
				structuredOutputSchema: jsonAny(),
				callers: ["model", "tools"],
				replay: "safe",
				execute: (args) => call(() => this.cancel((args as { runId: string }).runId)),
			}),
			defineTool({
				name: "automation_signal",
				description: "Deliver a JSON value to a run waiting for a signal wait of the given name.",
				parameters: object({ runId: str(), wait: str(), value: opt(jsonAny()) }),
				structuredOutputSchema: jsonAny(),
				callers: ["model", "tools"],
				replay: "unsafe",
				execute: (args) => {
					const input = args as { runId: string; wait: string; value?: JsonValue };
					return call(() => this.signal(input.runId, input.wait, input.value ?? null));
				},
			}),
			defineTool({
				name: "automation_hooks",
				description: "List webhook trigger endpoints for the automations (all, or one automation's), with their secret paths.",
				parameters: object({ name: opt(str()) }),
				structuredOutputSchema: jsonAny(),
				callers: ["model", "tools"],
				replay: "safe",
				execute: (args) => {
					const input = args as { name?: string };
					return call(() => this.hooks(input.name), (hooks) => ({ hooks }));
				},
			}),
		];
	}
}
