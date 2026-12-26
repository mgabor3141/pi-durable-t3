// T3's orchestrator tools on this host (`OrchestratorMcpService`), behind `/mcp`: the thread tools (`t3_thread_list`,
// `t3_thread_read`, `t3_thread_search` and `t3_thread_log` (this host's own, over `thread-reading.ts`), `t3_thread_send`,
// `t3_thread_wait`, `t3_thread_interrupt`, `t3_thread_update`, and `create_threads`, which a client outside a thread is
// refused, as in T3) and the scheduled-task tools, which agents inside the host also call (`thread-tools.ts`), as their
// own thread. Inputs and results are the contract's (`orchestratorMcp.ts`); a refusal
// is its `OrchestratorMcpFailure`.
import { createHash, randomUUID } from "node:crypto";
import {
	OrchestratorMcpFailure,
	type OrchestratorMcpCreateThreadsInput,
	type OrchestratorMcpCreateThreadsResult,
	type OrchestratorMcpThreadDetail,
	type OrchestratorMcpThreadInterruptInput,
	type OrchestratorMcpThreadInterruptResult,
	type OrchestratorMcpThreadListInput,
	type OrchestratorMcpThreadListItem,
	type OrchestratorMcpThreadListResult,
	type OrchestratorMcpThreadReadInput,
	type OrchestratorMcpThreadReadResult,
	type OrchestratorMcpThreadRun,
	type OrchestratorMcpThreadSendInput,
	type OrchestratorMcpThreadSendResult,
	type OrchestratorMcpThreadTimelineItem,
	type OrchestratorMcpThreadWaitInput,
	type OrchestratorMcpThreadWaitResult,
	type OrchestrationV2Run,
	type OrchestrationV2ThreadProjection,
	type OrchestrationV2ThreadShell,
	type OrchestrationV2TurnItem,
	EnvironmentId,
	ThreadId,
	type ThreadMetadataMcpUpdateInput,
	type ThreadMetadataMcpUpdateResult,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { formatThreadLink, hasThreadLinks, parseThreadLinkHref, threadLinkCandidates, threadLinkRefs } from "@t3tools/shared/threadLinks";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { topOfPinnedRunOrderKey } from "@t3tools/shared/pinOrderKey";
import { type AuthMcpClientAccess, idleCompactionOf, ProjectId, type ProviderInteractionMode, type RuntimeMode, scheduledTaskEffectiveSendMode, scheduledTaskThreadMode } from "@t3tools/contracts";
import { withoutWebhookUrlToken } from "@t3tools/t3-server/webhookUrlToken";
import * as DateTime from "effect/DateTime";
import type { Bridge } from "./bridge.ts";
import { pendingQuestions } from "./child-questions.ts";
import { type DispatchCommand, dispatchCommand } from "./dispatch.ts";
import { CommandError } from "./errors.ts";
import { FRESH_SESSION_UNSUPPORTED, type ScheduledTasks } from "./scheduled-tasks.ts";
import { ProjectConflict, ProjectNotFound } from "../registry.ts";
import type { ProjectMutation } from "./bridge.ts";
import type {
	OrchestratorMcpDeleteScheduledTaskInput,
	OrchestratorMcpDeleteScheduledTaskResult,
	OrchestratorMcpListScheduledTasksInput,
	OrchestratorMcpListScheduledTasksResult,
	OrchestratorMcpSaveScheduledTaskInput,
	OrchestratorMcpScheduledTask,
	ScheduledTask,
	ScheduledTaskUpsertInput,
} from "@t3tools/contracts";
import type { Logger } from "./logging.ts";
import type { MessageOrigin } from "./message-origin.ts";
import { isSnoozed } from "./sidebar.ts";
import { withoutWebhookSigningSecret } from "./thread-log.ts";
import { type LogWindow, logThread, searchThreads, ThreadReadingError, threadNotFoundMessage, type ThreadSearchInput } from "./thread-reading.ts";

/** Who is calling: the thread the call comes from, or the MCP client that signed in over OAuth (`./mcp-oauth.ts`) with
 * the access the user approved, and the narrower modes it asked for on this request (T3's `narrowedTo`, from
 * `T3-Mode-Limit`); and the web origin its links should open in. */
export type Caller = {
	readonly threadId?: string;
	readonly webOrigin?: string;
	readonly client?: { readonly sessionId: string; readonly label?: string; readonly access: AuthMcpClientAccess; readonly narrowedTo?: ClientModes };
};

/** A runtime and an interaction mode together (T3's `ClientModes`). */
export type ClientModes = { readonly runtimeMode: RuntimeMode; readonly interactionMode: ProviderInteractionMode };

/** How much a runtime mode allows, narrowest first (T3's `runtimeModeRank`). */
const RUNTIME_MODE_RANK: Record<RuntimeMode, number> = { "approval-required": 0, "auto-accept-edits": 1, auto: 2, "full-access": 3 };
/** How much an interaction mode allows: plan, then default (T3's `interactionModeRank`). */
const INTERACTION_MODE_RANK: Record<ProviderInteractionMode, number> = { plan: 0, default: 1 };

/** The modes a client's writes are capped at (T3's `clientModeCeiling`): what it was approved with (the narrowest
 * runtime mode for read-only), narrowed by what it asked for on this request. */
const clientCeiling = (client: NonNullable<Caller["client"]>): ClientModes => {
	const approved: ClientModes = { runtimeMode: client.access === "read-only" ? "approval-required" : client.access, interactionMode: "default" };
	const asked = client.narrowedTo;
	if (asked === undefined) return approved;
	return {
		runtimeMode: RUNTIME_MODE_RANK[asked.runtimeMode] < RUNTIME_MODE_RANK[approved.runtimeMode] ? asked.runtimeMode : approved.runtimeMode,
		interactionMode: INTERACTION_MODE_RANK[asked.interactionMode] < INTERACTION_MODE_RANK[approved.interactionMode] ? asked.interactionMode : approved.interactionMode,
	};
};

/** The namespace of a caller's request keys (T3's `requestNamespace`): its thread, or `client:<session>`. */
const namespaceOf = (caller: Caller): string | undefined => caller.threadId ?? (caller.client === undefined ? undefined : `client:${caller.client.sessionId}`);

type Failure = OrchestratorMcpFailure["code"];
type ProjectRecord = ReturnType<Bridge["projectRecords"]>[number];
const fail = (code: Failure, message: string): never => {
	throw new OrchestratorMcpFailure({ code, message });
};

/** How long an answer to a question card waits to see the card answered, before it returns all the same. */
const RESOLVE_WAIT_MS = 10_000;
// T3's defaults and bounds (`OrchestratorMcpService`).
const DEFAULT_THREAD_LIST_LIMIT = 10;
const DEFAULT_THREAD_READ_LIMIT = 10;
const DEFAULT_THREAD_RUN_LIMIT = 10;
const DEFAULT_THREAD_ITEM_MAX_CHARS = 500;
// T3 0.1.11: a wait answers before common MCP client timeouts, and a read fits what Claude Code shows inline (bytes, not
// characters: CJK text runs near one token per character).
const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
const MAX_WAIT_TIMEOUT_MS = 45_000;
const THREAD_READ_RESULT_MAX_BYTES = 30_000;
// T3 0.1.14: a read that cuts an item says how to read the rest.
const THREAD_READ_TRUNCATED_NOTE =
	"Some items are cut off (`textTruncated`). For the rest, raise `maxCharsPerItem`, or read again with that `itemId` and `textOffset=nextTextOffset`.";

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

/** T3's `textPageEnd`: where a page of `maxChars` from `offset` ends, never between the halves of a surrogate pair. */
function textPageEnd(text: string | null, offset: number, maxChars: number): number {
	const end = offset + maxChars;
	if (text === null || end >= text.length) return end;
	const last = text.charCodeAt(end - 1);
	if (last < 0xd800 || last > 0xdbff) return end;
	return end - 1 > offset ? end - 1 : end + 1;
}

/** T3 0.1.14's `firstLineTitle`: thread and scheduled-task lists render titles on one line, so a given title keeps its
 * first line that is not blank. */
const firstLineTitle = (title: string | undefined): string | undefined =>
	title
		?.split(/[\r\n\u2028\u2029]/)
		.find((line) => line.trim().length > 0)
		?.trim();

const titleGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** T3 0.1.14's `promptTitle`: a task's title from its prompt's first line, at most 80 characters. */
function promptTitle(prompt: string): string {
	const line = prompt.split(/[\r\n\u2028\u2029]/, 1)[0]?.trim() ?? "";
	if (line.length <= 80) return line;
	// Cut between grapheme clusters so a flag or joined emoji is never left half drawn.
	let title = "";
	for (const { segment } of titleGraphemes.segment(line)) {
		if (title.length + segment.length > 80) break;
		title += segment;
	}
	return title;
}

/** T3 0.1.14's `textPageStart`: a page asked to start inside a surrogate pair starts at its first half. */
function textPageStart(text: string | null, offset: number): number {
	if (text === null || offset <= 0 || offset >= text.length) return offset;
	const code = text.charCodeAt(offset);
	const prev = text.charCodeAt(offset - 1);
	return code >= 0xdc00 && code <= 0xdfff && prev >= 0xd800 && prev <= 0xdbff ? offset - 1 : offset;
}

/** The longest length in [low, high] that `fits`, or `low - 1` (T3's binary search). */
function longestFitting(low: number, high: number, fits: (length: number) => boolean): number {
	let best = low - 1;
	while (low <= high) {
		const mid = Math.floor((low + high) / 2);
		if (fits(mid)) {
			best = mid;
			low = mid + 1;
		} else high = mid - 1;
	}
	return best;
}

const iso = (value: DateTime.DateTime) => DateTime.formatIso(value);
const isActive = (run: OrchestrationV2Run) => run.status === "preparing" || run.status === "starting" || run.status === "running" || run.status === "waiting";
const isTerminal = (run: OrchestrationV2Run) => ["completed", "failed", "cancelled", "interrupted", "rolled_back"].includes(run.status);
const byOrdinalDesc = (runs: readonly OrchestrationV2Run[]) => runs.toSorted((left, right) => right.ordinal - left.ordinal);
const latestRun = (projection: Pick<OrchestrationV2ThreadProjection, "runs">) => byOrdinalDesc(projection.runs)[0];
const latestActiveRun = (projection: Pick<OrchestrationV2ThreadProjection, "runs">) => byOrdinalDesc(projection.runs.filter(isActive))[0];

/** T3's `threadStatus`, from the shell for a list and (since 0.1.14) a read alike: a running turn's status, else the
 * latest run's, but a thread whose children still work for it (pending background work that holds it) is `waiting`
 * unless its run failed. The shell leaves out T3's idle compactions and a held queue, so neither is a read's status. */
function threadStatus(shell: Pick<OrchestrationV2ThreadShell, "activityRunStatus" | "status" | "pendingBackgroundTasks">): string {
	if (shell.activityRunStatus != null) return shell.activityRunStatus;
	if (shell.status === "failed") return shell.status;
	return backgroundWorkHoldsCompletion(shell.pendingBackgroundTasks ?? []) ? "waiting" : shell.status;
}

/** T3 0.1.14's `detailActiveRunId`: the shell's active run, else the run a `waiting` activity waits in. A run here goes
 * on while a question card waits (its status stays `running`), so the shell's active run names it. */
function detailActiveRunId(shell: OrchestrationV2ThreadShell, projection: Pick<OrchestrationV2ThreadProjection, "runs">): string | null {
	if (shell.activeRunId !== null) return shell.activeRunId;
	if (shell.activityRunStatus !== "waiting") return null;
	if (shell.status === "waiting") return shell.latestRunId;
	return byOrdinalDesc(projection.runs.filter((run) => run.status === "waiting"))[0]?.id ?? null;
}

/** T3's `threadSnooze`, `pinned` and `threadBackgroundWork` fields of a list item and a read's thread, from the shell. */
function shellState(shell: OrchestrationV2ThreadShell, now: number) {
	const snoozed = isSnoozed(shell, now);
	return {
		snoozed,
		snoozedUntil: snoozed && shell.snoozedUntil != null ? iso(shell.snoozedUntil) : null,
		pinned: shell.pinnedAt != null,
		blockedOnThreadWait: shell.blockedOnThreadWait === true,
		pendingBackgroundTasks: (shell.pendingBackgroundTasks ?? []).map((task) => ({
			taskId: task.taskId,
			kind: task.kind,
			...(task.description === undefined ? {} : { description: task.description }),
			...(task.awaited === undefined ? {} : { awaited: task.awaited }),
			...(task.kind === "subagent" && task.childThreadId !== undefined ? { childThreadId: task.childThreadId } : {}),
		})),
	};
}

/** A run a subagent's report started, not a person or another agent's message (`orchestration.ts` mints the ids). T3
 * calls these automatic: its notification and delegated-completion messages. */
const isReportRun = (run: OrchestrationV2Run) => (run.userMessageId as string).startsWith("n-");

/** Whether a message steered into run `runId` (a steer, or a queued message promoted to one) was read at or after
 * `since` (T3 0.1.12's `settleAfterRun`: such a message supersedes a request to settle made before it was read). */
export function steeredSince(projection: Pick<OrchestrationV2ThreadProjection, "turnItems">, runId: string, since: number): boolean {
	return projection.turnItems.some(
		(item) =>
			item.type === "user_message" &&
			(item.runId as string | null) === runId &&
			(item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer") &&
			item.completedAt !== null &&
			DateTime.toEpochMillis(item.completedAt) >= since,
	);
}

/**
 * T3's `settleAfterRun` decision (0.1.9), for a thread whose own agent asked to settle it during the completed run at
 * `ordinal`: what the runs after that one say.
 * - A run or message that is not a report: someone wrote to the thread, so it stays active (`"leave"`).
 * - A report's run still working: wait (`undefined`).
 * - A report's run that ended other than completed: the thread stays active.
 * - Otherwise settle, naming the latest run, so a run that starts before the settle lands refuses it.
 * T3 0.1.11 also passes over a queued run that Send now cancelled when it moved its message into the asking run, and a
 * report's run cancelled before it started. Neither leaves a run in this projection: a promoted message is placed in
 * the run it steers, and a report taken back leaves the queue with its submission.
 */
export function settleVerdict(projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">, ordinal: number): { latestRunId: string } | "leave" | undefined {
	const following = projection.runs.filter((candidate) => candidate.ordinal > ordinal);
	const followingIds = new Set(following.map((candidate) => candidate.id as string));
	const written = projection.messages.some((message) => message.role === "user" && followingIds.has(message.runId as string) && !(message.id as string).startsWith("n-"));
	if (written || following.some((candidate) => !isReportRun(candidate))) return "leave";
	if (following.some(isActive)) return undefined;
	if (following.some((candidate) => candidate.status !== "queued" && candidate.status !== "completed")) return "leave";
	const latest = byOrdinalDesc(projection.runs)[0];
	return latest === undefined ? "leave" : { latestRunId: latest.id as string };
}

/** An id for one operation of one request, stable across a retry with the same `clientRequestId` (T3's `stableCommandId`). */
const stableId = (...parts: readonly (string | number | undefined)[]) =>
	createHash("sha256").update(parts.map((part) => String(part ?? "")).join("\0")).digest("base64url").slice(0, 24);

/** T3's `turnItemText`: what a timeline item says, as text. */
function turnItemText(item: OrchestrationV2TurnItem): string | null {
	const json = (value: unknown) => {
		try {
			return JSON.stringify(value, null, 2);
		} catch {
			return String(value);
		}
	};
	const it = item as Record<string, unknown> & { type: string };
	switch (it.type) {
		case "notification":
			return [it.summary as string, it.detail as string | undefined].filter((part) => part !== undefined).join("\n");
		case "user_message":
		case "assistant_message":
		case "reasoning":
			return it.text as string;
		case "proposed_plan":
			return it.markdown as string;
		case "command_execution":
			return [`$ ${it.input as string}`, it.output as string | undefined].filter((line) => line !== undefined).join("\n");
		case "run_interrupt_request":
		case "run_interrupt_result":
		case "system_notice":
			return it.message as string;
		case "error":
			return (it.failure as { message: string }).message;
		case "compaction":
			return (it.summary as string | undefined) ?? null;
		case "fork":
			return `Forked to thread ${it.targetThreadId as string}.`;
		case "subagent":
			return (it.result as string | null) ?? (it.progress as string | undefined) ?? (it.prompt as string);
		case "dynamic_tool":
			return json({ toolName: it.toolName, input: withoutWebhookSigningSecret(it.input), output: it.output });
		case "user_input_request": {
			// T3 0.1.14: an answered card reads as its answers (with any files by question) and its questions.
			const card = item as Extract<OrchestrationV2TurnItem, { type: "user_input_request" }>;
			if (card.questionAnswer === undefined) return json(card.questions);
			const attachmentsByQuestionId = Object.fromEntries(
				Object.entries(card.questionAnswer.attachmentsByQuestionId).flatMap(([questionId, attachments]) =>
					attachments === undefined || attachments.length === 0 ? [] : [[questionId, attachments.map(({ type, id, name, mimeType, sizeBytes }) => ({ type, id, name, mimeType, sizeBytes }))]],
				),
			);
			return json({ answers: card.questionAnswer.answers, ...(Object.keys(attachmentsByQuestionId).length === 0 ? {} : { attachmentsByQuestionId }), questions: card.questions });
		}
		default:
			return null;
	}
}

export class ThreadOps {
	readonly #bridge: Bridge;
	readonly #environmentId: string;
	readonly #log: Logger;
	readonly #scheduledTasks: ScheduledTasks | undefined;

	constructor(bridge: Bridge, environmentId: string, log: Logger, scheduledTasks?: ScheduledTasks) {
		this.#scheduledTasks = scheduledTasks;
		this.#bridge = bridge;
		this.#environmentId = environmentId;
		this.#log = log;
	}

	/** T3's `threadLinkFor`: a link into the caller's web app, else a `t3://` thread link. */
	#link(caller: Caller, threadId: string): string {
		return caller.webOrigin === undefined
			? formatThreadLink({ environmentId: EnvironmentId.make(this.#environmentId), threadId: ThreadId.make(threadId) })
			: `${caller.webOrigin}/${encodeURIComponent(this.#environmentId)}/${encodeURIComponent(threadId)}`;
	}

	/** The calling thread's shell; a caller that names a thread that is gone is refused. */
	#caller(caller: Caller): OrchestrationV2ThreadShell | undefined {
		if (caller.threadId === undefined) return undefined;
		const shell = this.#shell(caller.threadId);
		if (shell === undefined) fail("parent_not_active", `The calling thread ${caller.threadId} no longer exists.`);
		return shell;
	}

	/**
	 * T3's `writesThreads` check: a read-only client writes nothing, and a client may not drive a thread broader than
	 * the access it was approved for. Every thread here runs at `full-access`, so only a `full-access` client writes.
	 */
	#mayWrite(caller: Caller, threadId: string | undefined): void {
		const client = caller.client;
		if (client === undefined) return;
		if (client.access === "read-only") fail("capability_denied", "This tool changes the environment, and this MCP client was approved for read-only access.");
		const target = threadId === undefined ? undefined : this.#shell(threadId);
		if (target === undefined) return;
		const ceiling = clientCeiling(client);
		const escalation =
			RUNTIME_MODE_RANK[target.runtimeMode] > RUNTIME_MODE_RANK[ceiling.runtimeMode]
				? "runtime_mode_escalation_denied"
				: INTERACTION_MODE_RANK[target.interactionMode] > INTERACTION_MODE_RANK[ceiling.interactionMode]
					? "interaction_mode_escalation_denied"
					: undefined;
		if (escalation !== undefined) {
			// T3 0.1.11's words for a thread above the caller's limit (`assertTargetWithinLimits`).
			fail(
				escalation,
				`Thread "${target.id}" runs in ${target.runtimeMode}/${target.interactionMode}, above this caller's ${ceiling.runtimeMode}/${ceiling.interactionMode} limit. For linked calls, this limit is also capped by the link's approved access. This call does not create an approval request. Have the user act directly in the target thread through an authorized client.`,
			);
		}
	}

	/**
	 * T3's `writesEnvironment` check: changing projects or running a scheduled task needs a full-access/default caller
	 * (`assertFullAccess`). Every thread here runs at `full-access`, so only a client approved or narrowed below it is
	 * refused.
	 */
	#writesEnvironment(caller: Caller): void {
		this.#mayWrite(caller, undefined);
		const ceiling = caller.client === undefined ? undefined : clientCeiling(caller.client);
		if (ceiling !== undefined && (ceiling.runtimeMode !== "full-access" || ceiling.interactionMode !== "default")) {
			fail("capability_denied", "Changing projects or environment settings needs a live full-access/default calling thread or a full-access client.");
		}
	}

	#shell(threadId: string): OrchestrationV2ThreadShell | undefined {
		return this.#bridge.hasThread(threadId) ? this.#bridge.threadShell(threadId) : undefined;
	}

	/**
	 * T3's `threadNotFound`: agents paste the `link` of a result where its id goes, so a link that names a thread here is
	 * answered with the id to pass. A link is T3's (`t3-thread://`, hosted) or the web app link this host gives a client
	 * (`<origin>/<environment>/<thread>`). A link that names another environment is answered by pointing at that
	 * environment's MCP namespace (`thread-reading.ts`). T3's other hints do not apply: no thread id here has a `mcp:` or
	 * delegated-task prefix to suggest.
	 */
	#notFound(threadId: string, message: string): never {
		const environmentId = EnvironmentId.make(this.#environmentId);
		const candidates: string[] = [];
		if (hasThreadLinks(threadId)) {
			const link = parseThreadLinkHref(threadId);
			const refs = link === null ? threadLinkRefs(threadId, environmentId) : threadLinkCandidates(link, environmentId);
			candidates.push(...refs.filter((ref) => ref.environmentId === environmentId).map((ref) => ref.threadId as string));
		} else if (URL.canParse(threadId)) {
			const segments = new URL(threadId).pathname.split("/");
			const decode = (segment: string | undefined) => {
				try {
					return segment === undefined ? undefined : decodeURIComponent(segment);
				} catch {
					return undefined;
				}
			};
			const thread = decode(segments.at(-1));
			if (decode(segments.at(-2)) === this.#environmentId && thread !== undefined) candidates.push(thread);
		}
		const suggested = candidates.find((candidate) => this.#bridge.hasThread(candidate));
		if (suggested !== undefined) fail("thread_not_found", `\`${threadId}\` is a thread link, not a thread id. Pass \`${suggested}\` instead.`);
		return fail("thread_not_found", threadNotFoundMessage(threadId, this.#environmentId, message));
	}

	async #projection(threadId: string): Promise<OrchestrationV2ThreadProjection> {
		if (!this.#bridge.hasThread(threadId)) this.#notFound(threadId, `Thread ${threadId} was not found.`);
		try {
			return (await this.#bridge.projection(threadId)).projection;
		} catch (error) {
			return fail("orchestration_error", `Unable to read thread ${threadId}: ${(error as Error).message}`);
		}
	}

	#listItem(caller: Caller, shell: OrchestrationV2ThreadShell): OrchestratorMcpThreadListItem {
		const settled = shell.settledOverride === "settled";
		return {
			threadId: shell.id,
			projectId: shell.projectId,
			title: shell.title,
			link: this.#link(caller, shell.id),
			createdBy: shell.createdBy,
			creationSource: shell.creationSource,
			status: threadStatus(shell),
			latestRunId: shell.latestRunId,
			providerInstanceId: shell.modelSelection.instanceId,
			model: shell.modelSelection.model,
			runtimeMode: shell.runtimeMode,
			interactionMode: shell.interactionMode,
			linkedPullRequest: shell.linkedPullRequest ?? null,
			pullRequests: [],
			settled,
			settledAt: settled && shell.settledAt !== null ? iso(shell.settledAt) : null,
			...shellState(shell, Date.now()),
			parentThreadId: shell.lineage.parentThreadId,
			relationshipToParent: shell.lineage.relationshipToParent,
			itemCount: shell.visibleItemCount,
			createdAt: iso(shell.createdAt),
			updatedAt: iso(shell.updatedAt),
		} as OrchestratorMcpThreadListItem;
	}

	/** `t3_thread_list`: threads newest first, in the project named (or all). */
	list(caller: Caller, input: OrchestratorMcpThreadListInput): OrchestratorMcpThreadListResult {
		const projectId =
			input.allProjects === true ? null : (input.projectId ?? fail("target_required", "Pass projectId, or allProjects: true for every project. This MCP client is not running inside a T3 thread."));
		// T3 0.1.11: a project that does not exist is named, rather than answered with no threads.
		if (projectId !== null) this.#project(projectId);
		const statuses = input.statuses === undefined || input.statuses.length === 0 ? null : new Set<string>(input.statuses);
		// T3 0.1.14: compared NFC-normalised, so an accent typed as a combining mark still matches.
		const titleContains = input.titleContains?.normalize("NFC").toLocaleLowerCase();
		const now = Date.now();
		const threads = this.#bridge
			.shellSnapshot()
			.threads.filter((shell) => projectId === null || shell.projectId === projectId)
			// T3's ThreadManagementService: side chats are never listed.
			.filter((shell) => shell.lineage.sideChat !== true)
			.filter((shell) => input.includeSubagents !== false || shell.lineage.relationshipToParent !== "subagent")
			.filter((shell) => statuses === null || statuses.has(threadStatus(shell)))
			.filter((shell) => input.settled === undefined || (shell.settledOverride === "settled") === input.settled)
			.filter((shell) => input.snoozed === undefined || isSnoozed(shell, now) === input.snoozed)
			.filter((shell) => titleContains === undefined || shell.title.normalize("NFC").toLocaleLowerCase().includes(titleContains))
			.toSorted((left, right) => DateTime.toEpochMillis(right.createdAt) - DateTime.toEpochMillis(left.createdAt));
		const cursor = input.cursor ?? 0;
		const page = threads.slice(cursor, cursor + (input.limit ?? DEFAULT_THREAD_LIST_LIMIT));
		return {
			projectId: projectId as never,
			currentThreadId: null,
			threads: page.map((shell) => this.#listItem(caller, shell)),
			nextCursor: cursor + page.length < threads.length ? cursor + page.length : null,
			total: threads.length,
		} as OrchestratorMcpThreadListResult;
	}

	/** `t3_thread_read`: a page of the thread's timeline (`messages`: messages and plans; `activity`: every item). */
	async read(caller: Caller, input: OrchestratorMcpThreadReadInput): Promise<OrchestratorMcpThreadReadResult> {
		const projection = await this.#projection(input.threadId);
		const shell = this.#shell(input.threadId)!;
		const view = input.view ?? "messages";
		const limit = input.limit ?? DEFAULT_THREAD_READ_LIMIT;
		const maxChars = input.maxCharsPerItem ?? DEFAULT_THREAD_ITEM_MAX_CHARS;
		const visible = projection.visibleTurnItems;
		// T3's paging (`readThread` over `ProjectionStore.getTimelinePage`): a cursorless read is newest first (since
		// 0.1.12 a client's too); `beforePosition` pages back, `afterPosition` reads forward (`-1`: from the start).
		const newestFirst = input.itemId === undefined && (input.beforePosition !== undefined || input.afterPosition === undefined);
		const after = input.afterPosition ?? -1;
		const matching = visible.filter((row) =>
			input.itemId === undefined ? view === "activity" || ["user_message", "assistant_message", "proposed_plan"].includes(row.item.type) : row.sourceItemId === input.itemId,
		);
		const timeline = (() => {
			if (input.itemId !== undefined) return { rows: matching.slice(0, limit), hasMore: matching.length > limit, hasEarlier: false };
			const earlier = matching.some((row) => row.position <= after);
			if (!newestFirst) {
				const following = matching.filter((row) => row.position > after);
				return { rows: following.slice(0, limit), hasMore: following.length > limit, hasEarlier: earlier };
			}
			const before = input.beforePosition ?? Number.POSITIVE_INFINITY;
			const between = matching.filter((row) => row.position > after && row.position < before);
			const rows = between.slice(Math.max(0, between.length - limit));
			return { rows, hasMore: matching.some((row) => row.position >= before), hasEarlier: earlier || between.length > rows.length };
		})();
		const messages = new Map(projection.messages.map((message) => [message.id as string, message]));
		const item = (row: (typeof visible)[number], chars: number, title = row.item.title): OrchestratorMcpThreadTimelineItem => {
			// T3 0.1.12: a webhook URL's token is withheld (Settings shows the whole URL).
			const itemText = turnItemText(row.item);
			const text = itemText === null ? null : withoutWebhookUrlToken(itemText);
			const offset = textPageStart(text, input.itemId === undefined ? 0 : (input.textOffset ?? 0));
			const end = textPageEnd(text, offset, chars);
			const truncated = text !== null && text.length > end;
			const messageId = row.item.type === "user_message" || row.item.type === "assistant_message" ? row.item.messageId : null;
			const message = messageId === null ? undefined : messages.get(messageId as string);
			return {
				position: row.position,
				visibility: row.visibility,
				sourceThreadId: row.sourceThreadId,
				itemId: row.sourceItemId,
				...(row.item.type === "subagent" ? { subagentId: row.item.subagentId } : {}),
				runId: row.item.runId,
				messageId,
				// T3 0.1.12: an idle compaction's `/compact` is the system's, not the agent's that the message names.
				createdBy: message === undefined ? null : idleCompactionOf(message) !== undefined ? "system" : message.createdBy,
				creationSource: message?.creationSource ?? null,
				...(message?.senderThreadId === undefined ? {} : { senderThreadId: message.senderThreadId }),
				type: row.item.type,
				status: row.item.status,
				title,
				text: text === null ? null : text.slice(offset, end),
				textTruncated: truncated,
				nextTextOffset: truncated ? end : null,
				updatedAt: iso(row.item.updatedAt),
			} as OrchestratorMcpThreadTimelineItem;
		};
		/** T3's `timelineItemWithin`: the item with its text cut, and an oversized title too, until its JSON fits. */
		const itemWithin = (row: (typeof visible)[number], maxBytes: number): OrchestratorMcpThreadTimelineItem => {
			const longestText = (title: string | null) => item(row, Math.max(longestFitting(2, maxChars - 1, (n) => jsonBytes(item(row, n, title)) <= maxBytes), 1), title);
			const cut = longestText(row.item.title);
			const title = cut.title;
			if (title === null || jsonBytes(cut) <= maxBytes) return cut;
			// Half the budget for the title keeps `textOffset` pages of the text useful.
			const cutTitle = (chars: number) => title.slice(0, chars === 0 ? 0 : textPageEnd(title, 0, chars));
			return longestText(cutTitle(Math.max(longestFitting(1, title.length - 1, (n) => jsonBytes({ ...cut, title: cutTitle(n) }) <= maxBytes / 2), 0)));
		};
		const settled = projection.thread.settledOverride === "settled";
		const thread = {
			threadId: projection.thread.id,
			projectId: projection.thread.projectId,
			title: projection.thread.title,
			link: this.#link(caller, projection.thread.id),
			createdBy: projection.thread.createdBy,
			creationSource: projection.thread.creationSource,
			status: threadStatus(shell),
			latestRunId: shell.latestRunId,
			activeRunId: detailActiveRunId(shell, projection),
			providerInstanceId: projection.thread.modelSelection.instanceId,
			model: projection.thread.modelSelection.model,
			runtimeMode: projection.thread.runtimeMode,
			interactionMode: projection.thread.interactionMode,
			linkedPullRequest: projection.thread.linkedPullRequest ?? null,
			pullRequests: [],
			titleRegeneration:
				projection.thread.titleRegeneration == null ? null : { requestId: projection.thread.titleRegeneration.requestId, startedAt: iso(projection.thread.titleRegeneration.startedAt) },
			lastTitleRegeneration:
				projection.thread.lastTitleRegeneration == null ? null : { ...projection.thread.lastTitleRegeneration, completedAt: iso(projection.thread.lastTitleRegeneration.completedAt) },
			branch: projection.thread.branch,
			worktreePath: projection.thread.worktreePath,
			parentThreadId: projection.thread.lineage.parentThreadId,
			relationshipToParent: projection.thread.lineage.relationshipToParent,
			runCount: projection.runs.length,
			itemCount: visible.length,
			pendingRequestCount: projection.runtimeRequests.filter((request) => request.status === "pending").length,
			archived: projection.thread.archivedAt !== null,
			settled,
			settledAt: settled && projection.thread.settledAt !== null ? iso(projection.thread.settledAt) : null,
			...shellState(shell, Date.now()),
			createdAt: iso(projection.thread.createdAt),
			updatedAt: iso(projection.thread.updatedAt),
		} as OrchestratorMcpThreadDetail;
		const recentRuns = byOrdinalDesc(projection.runs)
				.slice(0, input.runLimit ?? DEFAULT_THREAD_RUN_LIMIT)
				.map(
					(run): OrchestratorMcpThreadRun =>
						({
							runId: run.id,
							ordinal: run.ordinal,
							status: run.status,
							providerInstanceId: run.modelSelection.instanceId,
							model: run.modelSelection.model,
							requestedAt: iso(run.requestedAt),
							startedAt: run.startedAt === null ? null : iso(run.startedAt),
							completedAt: run.completedAt === null ? null : iso(run.completedAt),
						}) as OrchestratorMcpThreadRun,
				);
		// T3's `timelineItemsWithinBudget`: items from the end the caller pages toward while the result fits
		// `THREAD_READ_RESULT_MAX_BYTES`; never empty for a non-empty page.
		const budget = Math.max(THREAD_READ_RESULT_MAX_BYTES - jsonBytes({ thread, recentRuns, nextPosition: null, hasMore: false, earlierPosition: null, note: THREAD_READ_TRUNCATED_NOTE, items: [] }), THREAD_READ_RESULT_MAX_BYTES / 2);
		const kept: OrchestratorMcpThreadTimelineItem[] = [];
		let bytes = 0;
		for (const row of newestFirst ? timeline.rows.toReversed() : timeline.rows) {
			const next = item(row, maxChars);
			bytes += jsonBytes(next) + (kept.length === 0 ? 0 : 1);
			if (bytes <= budget) {
				kept.push(next);
				continue;
			}
			if (kept.length === 0) kept.push(itemWithin(row, budget));
			break;
		}
		const items = newestFirst ? kept.toReversed() : kept;
		const start = newestFirst ? timeline.rows.length - items.length : 0;
		return {
			thread,
			recentRuns,
			items,
			nextPosition: items.at(-1)?.position ?? null,
			hasMore: timeline.hasMore || (!newestFirst && items.length < timeline.rows.length),
			earlierPosition: timeline.hasEarlier || start > 0 ? (items[0]?.position ?? null) : null,
			...(items.some((item) => item.textTruncated) ? { note: THREAD_READ_TRUNCATED_NOTE } : {}),
		} as OrchestratorMcpThreadReadResult;
	}

	/**
	 * `t3_thread_search`: an agent's search (`agent-search.ts`, `thread-reading.ts`) over this host's threads, as T3's
	 * thread toolkit has the tool: `query`, `limit` (1–50) and `projectId`, with this host's own arguments beside them
	 * (`threadId`, `after`, `before`, `kinds`, `offset`). A hit names its T3 `source` (`user`, `assistant`), this host's
	 * `kind` (`user`, `prompt`, `assistant`, `summary`), its `entry` (where `t3_thread_log` opens) and `hits`; `link` is
	 * as `t3_thread_list` gives it. Every thread is searched (archived, subagents, side chats too), and titles are not.
	 */
	async search(caller: Caller, input: ThreadSearchInput): Promise<{ readonly currentThreadId: null; readonly matches: ReadonlyArray<Record<string, unknown>>; readonly more: boolean }> {
		if (input.threadId !== undefined && !this.#bridge.hasThread(input.threadId)) this.#notFound(input.threadId, `Thread ${input.threadId} was not found.`);
		try {
			const found = await searchThreads(this.#bridge, this.#environmentId, input);
			return {
				currentThreadId: null,
				matches: found.matches.map((match) => ({
					threadId: match.threadId,
					projectId: this.#bridge.threadProjectId(match.threadId) ?? "",
					title: match.title,
					link: this.#link(caller, match.threadId),
					source: match.kind === "assistant" ? "assistant" : "user",
					snippet: match.snippet,
					messageCreatedAt: match.at,
					kind: match.kind,
					...(match.tool === undefined ? {} : { tool: match.tool }),
					entry: match.entry,
					hits: match.hits,
				})),
				more: found.more,
			};
		} catch (error) {
			if (error instanceof ThreadReadingError) fail(error.code === "thread_not_found" ? "thread_not_found" : "invalid_request", error.message);
			throw error;
		}
	}

	/**
	 * `t3_thread_log`: a window of a thread's log, as an agent's `thread_log` reads it (`thread-log.ts`,
	 * `thread-reading.ts`): messages, tool calls and tool results, and compaction summaries, around `at` (an `entry`
	 * from `t3_thread_search`, default the newest), each cut at `maxChars`; `earlier` and `later` say what did not fit.
	 */
	async log(_caller: Caller, input: { readonly threadId: string; readonly at?: number; readonly before?: number; readonly after?: number; readonly maxChars?: number }): Promise<LogWindow> {
		if (!this.#bridge.hasThread(input.threadId)) this.#notFound(input.threadId, `Thread ${input.threadId} was not found.`);
		try {
			return await logThread(this.#bridge, this.#environmentId, input);
		} catch (error) {
			if (error instanceof ThreadReadingError) fail(error.code === "thread_not_found" ? "thread_not_found" : "invalid_request", error.message);
			throw error;
		}
	}

	/**
	 * `t3_thread_send`: a message from the caller (an agent, over MCP) to any thread. `auto` steers a running turn (or
	 * queues behind an agent's queued message) or starts one; `queue` waits for the running turn; `steer` and `restart`
	 * need a running turn.
	 */
	async send(caller: Caller, input: OrchestratorMcpThreadSendInput): Promise<OrchestratorMcpThreadSendResult> {
		this.#mayWrite(caller, input.threadId);
		// T3 0.1.9's "start a new provider session without the thread's earlier context": no thread here can (dispatch.ts).
		if (input.freshContext === true) fail("invalid_request", "freshContext is not supported by pi-durable-t3: a thread keeps its context. Start a new thread instead.");
		// T3 0.1.12's structured result (`t3_submit_output`, read back from `t3_thread_wait` as `output`): no run here is
		// asked for one, so a send that asks would run without it and its wait would never see the result.
		if (input.outputSchema !== undefined) fail("invalid_request", "outputSchema is not supported by pi-durable-t3: a run here returns its answer as text. Ask for the data in the message instead.");
		const before = await this.#projection(input.threadId);
		const mode = input.mode ?? "auto";
		const running = before.runs.find((run) => run.status === "running");
		const key = input.clientRequestId ?? randomUUID();
		const messageId = `mcp-${stableId(namespaceOf(caller), key, "thread-send", "message")}`;
		const commandId = `mcp-${stableId(namespaceOf(caller), key, "thread-send")}`;
		// A retry of a send that reached the thread (its message is there) is answered with what that send did, as T3
		// replays a command's receipt: a steer or restart whose turn has ended since is not refused, and nothing is sent.
		const sent = before.messages.some((message) => message.id === messageId);
		if ((mode === "steer" || mode === "restart") && running === undefined && !sent) {
			fail("thread_not_sendable", `Thread ${input.threadId} has no running turn that can be ${mode === "steer" ? "steered" : "restarted"}. Send with mode: "auto" or "queue" to start a new turn there.`);
		}
		// T3 0.1.11: an agent's `auto` send does not overtake its own message still queued (behind a `/compact`, say), so
		// it gets them in the order it sent them: it queues too. Since 0.1.12 only the same sender's message holds it back
		// (another agent's does not), and T3 also lets it pass one the sender queued on purpose (`mode: "queue"`), which
		// this host does not tell apart from one queued behind another.
		const agentQueued = before.runs.some((run) => {
			if (run.status !== "queued" || run.queueHeld === true) return false;
			const message = before.messages.find((candidate) => candidate.id === run.userMessageId);
			return message?.createdBy === "agent" && message.senderThreadId === caller.threadId;
		});
		if (!sent) {
			try {
				const origin: MessageOrigin | undefined =
					caller.threadId === undefined && caller.client !== undefined
						? {
								kind: "agent",
								key: `mcp-client:${caller.client.sessionId}`,
								...(caller.client.label === undefined ? {} : { aliases: [`mcp:${caller.client.label}`], name: caller.client.label }),
								id: caller.client.sessionId,
							}
						: undefined;
				await this.#bridge.sendFromOutside({
					threadId: input.threadId,
					commandId,
					messageId,
					text: input.message,
					mode: mode === "auto" ? (running === undefined ? "start" : agentQueued ? "queue" : "steer") : mode === "queue" ? (running === undefined ? "start" : "queue") : mode,
					// T3 names the calling thread as the sender (`senderThreadId`), which the message shows and the model is told.
					provenance: { createdBy: "agent", creationSource: "mcp", ...(caller.threadId === undefined ? {} : { senderThreadId: caller.threadId }) },
					...(origin === undefined ? {} : { origin }),
				});
			} catch (error) {
				fail(error instanceof CommandError ? "thread_not_sendable" : "orchestration_error", `Unable to send to thread ${input.threadId}: ${(error as Error).message}`);
			}
		}
		// The message's run, once the thread shows it: the run it started, the one it steered, or its queued run.
		const found = await this.#bridge.waitFor(
			input.threadId,
			(projection) => {
				const message = projection.messages.find((candidate) => candidate.id === messageId);
				const run = message?.runId == null ? undefined : projection.runs.find((candidate) => candidate.id === message.runId);
				if (run === undefined) return undefined;
				const item = projection.turnItems.find((candidate) => candidate.type === "user_message" && candidate.messageId === messageId) as { inputIntent?: string } | undefined;
				return { run, intent: item?.inputIntent };
			},
			15_000,
		);
		if (found === undefined) return fail("orchestration_error", `The message to thread ${input.threadId} was sent, but its run did not appear.`);
		// T3's `restartedAsNextTurn` (0.1.9): a restart that stopped the turn and ran the message as the next one is a
		// restart, not a start. Here every restart is that: the running turn is aborted and the message starts a new run.
		// A retry (`sent`) finds the restart's own run running: a restart that reached the thread was one, as T3 answers
		// from the command's own events.
		const restartedAsNextTurn = mode === "restart" && (sent || found.run.id !== running?.id);
		const delivery = restartedAsNextTurn ? "restarted" : found.run.status === "queued" || found.intent === "queued_turn" ? "queued" : found.intent === "turn_start" ? "started" : mode === "restart" ? "restarted" : "steered";
		return {
			threadId: input.threadId as never,
			link: this.#link(caller, input.threadId),
			messageId: messageId as never,
			runId: found.run.id,
			status: found.run.status,
			delivery,
		} as OrchestratorMcpThreadSendResult;
	}

	/** `t3_thread_wait`: until the thread's run (latest, or the one named) ends, or the time is up. Idle: at once. */
	async wait(caller: Caller, input: OrchestratorMcpThreadWaitInput): Promise<OrchestratorMcpThreadWaitResult> {
		const projection = await this.#projection(input.threadId);
		const selected = input.runId === undefined ? latestRun(projection) : projection.runs.find((run) => run.id === input.runId);
		if (input.runId !== undefined && selected === undefined) fail("run_not_found", `Run ${input.runId} was not found on thread ${input.threadId}.`);
		if (selected === undefined) return { threadId: input.threadId, runId: null, status: "idle", timedOut: false } as OrchestratorMcpThreadWaitResult;
		const timeoutMs = Math.min(MAX_WAIT_TIMEOUT_MS, Math.max(1, input.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS));
		const ended = await this.#bridge.waitFor(
			input.threadId,
			(current) => {
				const run = current.runs.find((candidate) => candidate.id === selected.id);
				return run !== undefined && isTerminal(run) ? run : undefined;
			},
			timeoutMs,
		);
		const run = ended ?? (await this.#projection(input.threadId)).runs.find((candidate) => candidate.id === selected.id) ?? selected;
		return { threadId: input.threadId, runId: run.id, status: run.status, timedOut: ended === undefined } as OrchestratorMcpThreadWaitResult;
	}

	/** `t3_thread_interrupt`: interrupt the thread's running turn (or the run named, if it is the running one; a queued one
	 * is cancelled); with `stop`, the thread's Stop. */
	async interrupt(caller: Caller, input: OrchestratorMcpThreadInterruptInput): Promise<OrchestratorMcpThreadInterruptResult> {
		this.#mayWrite(caller, input.threadId);
		const projection = await this.#projection(input.threadId);
		// T3's `stop` is its Stop button (`thread.stop`, then `stopDelegatedTasks`), whether or not a turn runs: the running
		// turn, the queue held, a wait for the provider's limit called off, the threads it started stopped. `runId` is not used.
		if (input.stop === true) {
			const active = latestActiveRun(projection);
			try {
				await this.#bridge.interrupt(input.threadId, { by: "agent", ...(input.reason === undefined || input.reason === "" ? {} : { reason: input.reason }) }, true);
			} catch (error) {
				// As T3: the cause goes to the log; the caller learns only that the stop failed.
				this.#log.warn("an agent's stop of a thread failed", { threadId: input.threadId, error: (error as Error).message });
				fail("orchestration_error", `Unable to stop thread ${input.threadId}.`);
			}
			return { threadId: input.threadId, runId: active?.id ?? null, status: active === undefined ? "no_active_run" : "interrupt_requested" } as OrchestratorMcpThreadInterruptResult;
		}
		const named = input.runId === undefined ? undefined : projection.runs.find((run) => run.id === input.runId);
		if (input.runId !== undefined && named === undefined) fail("run_not_found", `Run ${input.runId} was not found on thread ${input.threadId}.`);
		if (named !== undefined && isTerminal(named)) return { threadId: input.threadId, runId: named.id, status: named.status } as OrchestratorMcpThreadInterruptResult;
		// T3 0.1.12: a queued run named is cancelled, as Remove does in the queue.
		if (named?.status === "queued") {
			try {
				await this.#bridge.cancelQueued(input.threadId, named.id);
			} catch (error) {
				fail("orchestration_error", `Unable to interrupt thread ${input.threadId}: ${(error as Error).message}`);
			}
			return { threadId: input.threadId, runId: named.id, status: "interrupt_requested" } as OrchestratorMcpThreadInterruptResult;
		}
		const active = latestActiveRun(projection);
		if (active === undefined) {
			if (input.runId === undefined) return { threadId: input.threadId, runId: null, status: "no_active_run" } as OrchestratorMcpThreadInterruptResult;
			fail("thread_not_interruptible", `Run ${input.runId} on thread ${input.threadId} is not running.`);
		}
		if (input.runId !== undefined && active!.id !== input.runId) fail("thread_not_interruptible", `Run ${input.runId} is not the running turn of thread ${input.threadId}.`);
		try {
			// T3's `agentStopReason`: an agent's stop says so, with the reason it gave.
			await this.#bridge.interrupt(input.threadId, { by: "agent", ...(input.reason === undefined || input.reason === "" ? {} : { reason: input.reason }) });
		} catch (error) {
			fail("orchestration_error", `Unable to interrupt thread ${input.threadId}: ${(error as Error).message}`);
		}
		return { threadId: input.threadId, runId: active!.id, status: "interrupt_requested" } as OrchestratorMcpThreadInterruptResult;
	}

	/** `t3_thread_update`: rename a thread, or regenerate its title. */
	async update(caller: Caller, input: ThreadMetadataMcpUpdateInput): Promise<ThreadMetadataMcpUpdateResult> {
		const threadId = this.#target(caller, input.threadId);
		this.#mayWrite(caller, threadId);
		const commandId = `mcp-${stableId(namespaceOf(caller), input.clientRequestId ?? randomUUID(), "thread-update", input.action)}`;
		const command = { type: "thread.metadata.update", commandId, threadId, ...(input.action === "rename" ? { title: firstLineTitle(input.title) ?? input.title } : { regenerateTitle: true }) };
		let sequence = 0;
		try {
			sequence = await dispatchCommand(this.#bridge, command as unknown as DispatchCommand, { createdBy: "agent", creationSource: "mcp" }, this.#log);
		} catch (error) {
			fail(error instanceof CommandError ? "invalid_request" : "orchestration_error", `Unable to update thread ${threadId}: ${(error as Error).message}`);
		}
		const shell = this.#bridge.threadShell(threadId);
		return {
			threadId: threadId as never,
			action: input.action,
			commandId: commandId as never,
			sequence,
			title: shell.title,
			titleRegeneration: shell.titleRegeneration == null ? null : { requestId: shell.titleRegeneration.requestId, startedAt: iso(shell.titleRegeneration.startedAt) },
			linkedPullRequest: null,
			updatedAt: iso(shell.updatedAt),
		} as ThreadMetadataMcpUpdateResult;
	}

	/** `create_threads` acts as the calling thread (T3's `actsAsCaller`: the new threads' origin is its run), so a client
	 * outside a thread is refused, as T3 refuses it. Agents inside the host start threads with `thread_prompt`. */
	create(caller: Caller, _input: OrchestratorMcpCreateThreadsInput): OrchestratorMcpCreateThreadsResult {
		this.#mayWrite(caller, undefined);
		return fail("thread_credential_required", "create_threads acts as the calling T3 thread, so it needs an agent running inside T3 Code. This MCP client signed in from outside a thread.");
	}

	// ---- scheduled tasks (T3's `schedule_task`, `list_scheduled_tasks`, `delete_scheduled_task`) -------------------

	/** The modes a caller may start work at: a thread's own (every thread here runs at full-access/default), a client's
	 * ceiling. */
	#limits(caller: Caller): ClientModes {
		return caller.client === undefined ? { runtimeMode: "full-access", interactionMode: "default" } : clientCeiling(caller.client);
	}

	#tasks(): ScheduledTasks {
		return this.#scheduledTasks ?? fail("orchestration_error", "Scheduled tasks are not available on this host.");
	}

	/** The calling thread, which must have a live run (T3's `assertLiveCaller`); a client has none. */
	async #liveParent(caller: Caller): Promise<OrchestrationV2ThreadShell | undefined> {
		const parent = this.#caller(caller);
		if (parent === undefined) return undefined;
		if (latestActiveRun(await this.#projection(parent.id)) === undefined) fail("parent_not_active", "The calling provider no longer owns an active thread run.");
		return parent;
	}

	#project(projectId: string): { readonly id: string } {
		return this.#bridge.config.registry.list().find((project) => project.id === projectId) ?? fail("invalid_request", `Project ${projectId} was not found.`);
	}

	/** A task the caller may change: its runs (and its bound thread) run at modes no broader than the caller's. */
	async #ownedTask(caller: Caller, scheduledTaskId: string): Promise<ScheduledTask> {
		const task = this.#tasks().list().tasks.find((candidate) => candidate.id === scheduledTaskId) ?? fail("task_not_found", `Scheduled task ${scheduledTaskId} was not found.`);
		const limit = this.#limits(caller);
		const modes: ClientModes[] = [task, ...(task.threadId !== null && this.#bridge.hasThread(task.threadId) ? [this.#bridge.threadShell(task.threadId)] : [])];
		// T3's `requireScheduledTaskWithinLimits`, in `resolveRuntimeMode`'s and `resolveInteractionMode`'s words.
		for (const mode of modes) {
			if (RUNTIME_MODE_RANK[mode.runtimeMode] > RUNTIME_MODE_RANK[limit.runtimeMode]) fail("runtime_mode_escalation_denied", `Child runtime mode ${mode.runtimeMode} is broader than parent mode ${limit.runtimeMode}.`);
			if (INTERACTION_MODE_RANK[mode.interactionMode] > INTERACTION_MODE_RANK[limit.interactionMode]) fail("interaction_mode_escalation_denied", `Child interaction mode ${mode.interactionMode} is broader than parent mode ${limit.interactionMode}.`);
		}
		return task;
	}

	/** T3's `scheduledTaskSummary`: a webhook task with its URL, when this host knows where it is reached and `mayRun`. Since
	 * 0.1.11 the URL (a bearer credential) is returned only by the creation, to a caller allowed to start the task's
	 * runs; a list or an update leaves it out, and the user copies it from Settings. */
	#summary(task: ScheduledTask, mayRun: boolean): OrchestratorMcpScheduledTask {
		return {
			scheduledTaskId: task.id,
			title: task.title,
			prompt: task.prompt,
			enabled: task.enabled,
			projectId: task.projectId,
			boundThreadId: task.threadId,
			// Never true here: a task that asks for it is refused on save (`FRESH_SESSION_UNSUPPORTED`).
			freshSession: scheduledTaskThreadMode(task) === "fresh_session",
			// A fresh-session or new-thread task always queues; the stored mode returns with `continue`.
			sendMode: scheduledTaskEffectiveSendMode(task),
			schedule: task.schedule,
			nextRunAt: task.nextRunAt,
			lastRunStatus: task.lastRunStatus === "succeeded" && (task.lastRunQueued === true || task.lastRunInProgress === true) ? "running" : task.lastRunStatus,
			...(task.lastRunQueued === true ? { lastRunQueued: true } : {}),
			...(task.webhook?.url == null || !mayRun ? {} : { webhookUrl: task.webhook.url }),
			...(task.webhook === undefined ? {} : { webhookSignature: task.webhook.hasSecret ? "set" : "none" }),
		} as OrchestratorMcpScheduledTask;
	}

	async #upsert(input: ScheduledTaskUpsertInput, verb: string): Promise<ScheduledTask> {
		try {
			return (await this.#tasks().upsert(input)).task;
		} catch (error) {
			return fail("orchestration_error", `Could not ${verb} task: ${(error as Error).message}`);
		}
	}

	/**
	 * `schedule_task`: a new task (no `scheduledTaskId`), or a change to one. A new task runs at the caller's modes on the
	 * calling thread's model, posting each run into the calling thread (`bindToCurrentThread`, the default inside a thread
	 * of the same project) or starting a new thread per run at the project's root. T3 gives an unbound run a fresh
	 * worktree; this host has no worktrees, so it runs at the root, as a Scratch project's does in T3.
	 */
	async scheduleTask(caller: Caller, input: OrchestratorMcpSaveScheduledTaskInput): Promise<OrchestratorMcpScheduledTask> {
		this.#mayWrite(caller, undefined);
		const parent = await this.#liveParent(caller);
		const notInThread = "bindToCurrentThread needs an agent running inside a T3 thread.";
		const otherProject = "bindToCurrentThread binds to this thread, which belongs to a different project.";
		if (input.freshSession === true) fail("invalid_request", `freshSession: ${FRESH_SESSION_UNSUPPORTED}`);
		if (input.scheduledTaskId !== undefined) {
			const existing = await this.#ownedTask(caller, input.scheduledTaskId);
			if (input.bindToCurrentThread === true && (parent === undefined || parent.projectId !== existing.projectId)) fail("invalid_request", parent === undefined ? notInThread : otherProject);
			const threadId = input.bindToCurrentThread === undefined ? existing.threadId : input.bindToCurrentThread && parent !== undefined ? parent.id : null;
			const task = await this.#upsert(
				{
					id: existing.id,
					title: firstLineTitle(input.title) ?? existing.title,
					prompt: input.prompt ?? existing.prompt,
					enabled: input.enabled ?? existing.enabled,
					schedule: input.schedule ?? existing.schedule,
					projectId: existing.projectId,
					threadId,
					// T3's rule, without its fresh sessions: an edit that names no binding keeps the mode; unbinding, or a
					// task that already made a thread per run, runs in new threads; anything else continues one thread.
					threadMode:
						input.freshSession === undefined && input.bindToCurrentThread === undefined
							? scheduledTaskThreadMode(existing)
							: threadId === null && (input.bindToCurrentThread === false || scheduledTaskThreadMode(existing) === "new_thread")
								? "new_thread"
								: "continue",
					...(input.sendMode === undefined ? {} : { sendMode: input.sendMode }),
					workspaceStrategy: { type: "root" },
					modelSelection: existing.modelSelection,
					runtimeMode: existing.runtimeMode,
					interactionMode: existing.interactionMode,
					createdBy: existing.createdBy,
					creationSource: existing.creationSource,
				} as ScheduledTaskUpsertInput,
				"update scheduled",
			);
			return this.#summary(task, false);
		}
		if (input.prompt === undefined || input.schedule === undefined) fail("invalid_request", "A new scheduled task needs `prompt` and `schedule`.");
		const projectId = input.projectId ?? parent?.projectId ?? fail("target_required", "Pass projectId: this MCP client is not running inside a T3 thread.");
		this.#project(projectId);
		const bind = input.bindToCurrentThread ?? (parent !== undefined && parent.projectId === projectId);
		if (bind && (parent === undefined || parent.projectId !== projectId)) fail("invalid_request", parent === undefined ? notInThread : otherProject);
		const modelSelection = parent?.modelSelection ?? this.#projectDefaultModel(projectId).settings.defaultModelSelection ?? fail("invalid_request", `Project ${projectId} has no default model, so this caller cannot pick one for it.`);
		const derivedTitle = promptTitle(input.prompt!);
		const key = input.clientRequestId;
		const task = await this.#upsert(
			{
				title: firstLineTitle(input.title) ?? (derivedTitle.length > 0 ? derivedTitle : "Scheduled task"),
				prompt: input.prompt!,
				enabled: input.enabled ?? true,
				schedule: input.schedule!,
				projectId,
				threadId: bind && parent !== undefined ? parent.id : null,
				threadMode: bind ? "continue" : "new_thread",
				...(input.sendMode === undefined ? {} : { sendMode: input.sendMode }),
				workspaceStrategy: { type: "root" },
				modelSelection,
				runtimeMode: this.#limits(caller).runtimeMode,
				interactionMode: this.#limits(caller).interactionMode,
				createdBy: "agent",
				creationSource: "mcp",
				...(key === undefined ? {} : { commandId: `mcp-${stableId(namespaceOf(caller), key, "schedule-task")}` }),
			} as ScheduledTaskUpsertInput,
			"schedule",
		);
		this.#log.info("scheduled task saved by an agent", { scheduledTaskId: task.id, threadId: caller.threadId });
		// The creator may run it: a write needed a live caller (or a client that is not read-only), and the task runs at
		// the caller's own modes.
		return this.#summary(task, true);
	}

	/** `list_scheduled_tasks`: the given project's, else the calling thread's project's, else all of them; one task with
	 * `scheduledTaskId` (0.1.11). */
	listScheduledTasks(caller: Caller, input: OrchestratorMcpListScheduledTasksInput): OrchestratorMcpListScheduledTasksResult {
		const projectId = input.projectId ?? this.#caller(caller)?.projectId;
		const tasks = this.#tasks()
			.list()
			.tasks.filter((task) => (projectId === undefined || task.projectId === projectId) && (input.scheduledTaskId === undefined || task.id === input.scheduledTaskId));
		return { tasks: tasks.map((task) => this.#summary(task, false)) } as OrchestratorMcpListScheduledTasksResult;
	}

	/** `delete_scheduled_task`: it stops at once. */
	async deleteScheduledTask(caller: Caller, input: OrchestratorMcpDeleteScheduledTaskInput): Promise<OrchestratorMcpDeleteScheduledTaskResult> {
		this.#mayWrite(caller, undefined);
		await this.#liveParent(caller);
		const existing = await this.#ownedTask(caller, input.scheduledTaskId);
		try {
			await this.#tasks().delete({ id: existing.id });
		} catch (error) {
			fail("orchestration_error", `Could not delete scheduled task: ${(error as Error).message}`);
		}
		return { scheduledTaskId: existing.id, deleted: true } as OrchestratorMcpDeleteScheduledTaskResult;
	}

	// ---- projects (T3's project toolkit) ------------------------------------------------------------------------

	/** The model new threads in a project start on (T3's `resolveProjectSettings`): the project's override in the settings,
	 * else the environment's default model; a project record here holds none. */
	#projectDefaultModel(projectId: string) {
		return resolveProjectSettings(this.#bridge.config.settings.current(), ProjectId.make(projectId), null);
	}

	/** T3's `withSavedDefaultModel`: a project as the project tools report it, with the default model the settings save
	 * for it, and null when it has only the environment's. */
	#withSavedDefaultModel(project: ProjectRecord): ProjectRecord {
		const resolved = this.#projectDefaultModel(project.id);
		return { ...project, defaultModelSelection: resolved.sources.defaultModelSelection === "project" ? resolved.settings.defaultModelSelection : null };
	}

	/** `t3_project_list`: a page of every project, in the registry's order (T3's `listPage`: offset cursor, 20 a page). */
	projectList(_caller: Caller, input: { readonly cursor?: number; readonly limit?: number }): { projects: ProjectRecord[]; nextCursor: number | null } {
		const all = this.#bridge.projectRecords();
		const cursor = input.cursor ?? 0;
		const limit = input.limit ?? 20;
		return { projects: all.slice(cursor, cursor + limit).map((project) => this.#withSavedDefaultModel(project)), nextCursor: cursor + limit < all.length ? cursor + limit : null };
	}

	/** `t3_project_read`: one project. */
	projectRead(_caller: Caller, input: { readonly projectId: string }): ProjectRecord {
		return this.#withSavedDefaultModel(this.#bridge.projectRecords().find((project) => project.id === input.projectId) ?? fail("invalid_request", "The project was not found."));
	}

	/** `t3_project_create`: register a folder (made first with `createWorkspaceRootIfMissing`). The id derives from the
	 * folder, as for a project added in the UI. */
	async projectCreate(caller: Caller, input: Record<string, unknown> & { readonly title: string; readonly workspaceRoot?: string; readonly createWorkspaceRootIfMissing?: boolean }): Promise<ProjectRecord> {
		this.#writesEnvironment(caller);
		// T3 0.1.14 (#44277, #44463): a null default model and empty lists set nothing, so they are no field to refuse.
		const given = Object.fromEntries(Object.entries(input).filter(([key, value]) => !(key === "defaultModelSelection" && value === null) && !((key === "scripts" || key === "trackedFolders") && Array.isArray(value) && value.length === 0)));
		this.#onlyStoredFields("t3_project_create", given, ["title", "workspaceRoot", "createWorkspaceRootIfMissing"]);
		if (input.workspaceRoot === undefined) fail("invalid_request", "A project here needs a workspaceRoot: this host makes no git repositories.");
		const project = await this.#mutateProject(caller, {
			type: "project.create",
			projectId: "",
			commandId: randomUUID(),
			title: input.title,
			workspaceRoot: input.workspaceRoot,
			...(input.createWorkspaceRootIfMissing === undefined ? {} : { createWorkspaceRootIfMissing: input.createWorkspaceRootIfMissing }),
		});
		return project;
	}

	/** `t3_project_update`: rename, or point at another folder. Only the project changes: no file moves, and each thread
	 * keeps the folder it runs in. */
	async projectUpdate(caller: Caller, input: Record<string, unknown> & { readonly projectId: string; readonly title?: string; readonly workspaceRoot?: string }): Promise<ProjectRecord> {
		this.#writesEnvironment(caller);
		this.#onlyStoredFields("t3_project_update", input, ["projectId", "title", "workspaceRoot"]);
		return this.#withSavedDefaultModel(
			await this.#mutateProject(caller, {
				type: "project.update",
				projectId: input.projectId,
				commandId: randomUUID(),
				...(input.title === undefined ? {} : { title: input.title }),
				...(input.workspaceRoot === undefined ? {} : { workspaceRoot: input.workspaceRoot }),
			}),
		);
	}

	/** `t3_project_delete`: the project, and with `force` its threads; the folder stays. */
	async projectDelete(caller: Caller, input: { readonly projectId: string; readonly force?: boolean }): Promise<ProjectRecord> {
		this.#writesEnvironment(caller);
		// T3 0.1.11: an agent may not delete "No project" (with `force`, every Scratch thread would go with it).
		if (this.#bridge.isScratchProject(input.projectId)) fail("invalid_request", '"No project" is the built-in scratch project and cannot be deleted through MCP. The user can remove it in Settings.');
		return this.#mutateProject(caller, { type: "project.delete", projectId: input.projectId, commandId: randomUUID(), ...(input.force === undefined ? {} : { force: input.force }) });
	}

	/** A project here is a title and a folder: any other field T3's payload carries is refused by name, not dropped. */
	#onlyStoredFields(tool: string, input: Record<string, unknown>, stored: readonly string[]): void {
		const extra = Object.keys(input).filter((key) => key !== "environmentId" && !stored.includes(key) && input[key] !== undefined);
		if (extra.length > 0) fail("invalid_request", `${tool}: ${extra.join(", ")} ${extra.length === 1 ? "is" : "are"} not supported by pi-durable-t3; a project here has only a title and a folder.`);
	}

	/** The mutation, with T3's messages for its refusals (`projectFailure`); any other refusal keeps its own. */
	async #mutateProject(caller: Caller, mutation: ProjectMutation): Promise<ProjectRecord> {
		try {
			const project = await this.#bridge.mutateProject(mutation);
			this.#log.info("project changed over MCP or by an agent", { type: mutation.type, projectId: project.id, threadId: caller.threadId });
			return project;
		} catch (error) {
			const message = (error as Error).message ?? String(error);
			if (error instanceof ProjectNotFound || /was not found/.test(message)) fail("invalid_request", "The project was not found.");
			if (error instanceof ProjectConflict) fail("invalid_request", "The workspace is already registered to a project.");
			if (/is not empty/.test(message)) fail("invalid_request", "The project is not empty; force=true is required to delete it.");
			return fail("invalid_request", message);
		}
	}

	// ---- T3's thread toolkit: `t3_thread_organize`, `t3_queue`, `run_scheduled_task_now` ------------------------

	/** The thread a tool acts on (T3's `readThread`): the one named, else the caller's own. */
	#target(caller: Caller, threadId: string | undefined): string {
		const id = threadId ?? caller.threadId ?? fail("target_required", "Name a threadId outside a thread.");
		if (!this.#bridge.hasThread(id)) this.#notFound(id, `Thread ${id} was not found.`);
		return id;
	}

	/** One thread command, through the same dispatch as the web app's (T3's `dispatch`, `dispatchFailure`). */
	async #command(command: Record<string, unknown> & { readonly type: string; readonly threadId: string }): Promise<{ sequence: number }> {
		try {
			const sequence = await dispatchCommand(this.#bridge, { commandId: `mcp-${randomUUID()}`, ...command } as unknown as DispatchCommand, { createdBy: "agent", creationSource: "mcp" }, this.#log);
			return { sequence };
		} catch (error) {
			return fail(error instanceof CommandError ? "invalid_request" : "orchestration_error", (error as Error).message);
		}
	}

	/** `t3_thread_organize`: the sidebar's actions. A thread's own agent settling it mid-turn settles it when the turn
	 * ends, and only if the turn completes (T3's `settleThread` with `byOwnAgent`). */
	async organize(caller: Caller, input: { readonly threadId?: string; readonly action: "pin" | "unpin" | "snooze" | "unsnooze" | "settle" | "unsettle" | "archive" | "unarchive" | "mark_unread"; readonly snoozedUntil?: string }): Promise<{ sequence: number } | { settlesWhenTurnEnds: true }> {
		const threadId = this.#target(caller, input.threadId);
		this.#mayWrite(caller, threadId);
		switch (input.action) {
			case "settle": {
				const active = caller.threadId === threadId ? latestActiveRun(await this.#projection(threadId)) : undefined;
				if (active !== undefined) {
					this.#settleAfterRun(threadId, active.id as string);
					return { settlesWhenTurnEnds: true };
				}
				return this.#command({ type: "thread.settle", threadId });
			}
			case "snooze":
				if (input.snoozedUntil === undefined) fail("invalid_request", "snooze requires snoozedUntil.");
				return this.#command({ type: "thread.snooze", threadId, snoozedUntil: input.snoozedUntil });
			case "mark_unread":
				return this.#command({ type: "thread.mark-unread", threadId });
			case "pin": {
				// T3 0.1.11: an agent's pin lands at the top of Pinned, as a client's pin does (keyless, it would sort below every
				// keyed pin). The key is sent even for a thread already pinned: the pin ignores it then.
				const orderKey = topOfPinnedRunOrderKey(this.#bridge.threadRecords().flatMap((thread) => (thread.pinnedAt === undefined || thread.archivedAt !== undefined || thread.deletedAt !== null ? [] : [thread.pinOrderKey])));
				return this.#command({ type: "thread.pin", threadId, ...(orderKey === null ? {} : { orderKey }) });
			}
			default:
				return this.#command({ type: `thread.${input.action}`, threadId });
		}
	}

	/**
	 * Settle `threadId` once run `runId` has ended, if it completed (T3's `settleAfterRun`, waiting as long). Since T3
	 * 0.1.9 it looks at what came after the run (`settleVerdict`), and names the latest run it saw in the settle, which
	 * is refused when another started meanwhile: then it looks again. Not kept across a restart, as T3's is not.
	 */
	#settleAfterRun(threadId: string, runId: string): void {
		const requestedAt = Date.now();
		const unsettles = this.#bridge.sidebar.unsettles(threadId);
		const deadline = requestedAt + SETTLE_AFTER_RUN_WAIT_MS;
		const provenance = { createdBy: "agent", creationSource: "mcp" } as const;
		void (async () => {
			let ended: OrchestrationV2ThreadProjection | undefined;
			const run = await this.#bridge.waitFor(
				threadId,
				(projection) => {
					const found = projection.runs.find((candidate) => (candidate.id as string) === runId);
					if (found === undefined || isActive(found)) return undefined;
					ended = projection;
					return found;
				},
				SETTLE_AFTER_RUN_WAIT_MS,
			);
			if (run?.status !== "completed") return;
			// T3 0.1.12: a message steered into the run and read after the request supersedes it.
			if (ended !== undefined && steeredSince(ended, runId, requestedAt)) return;
			for (let attempt = 0; Date.now() < deadline; attempt++) {
				const verdict = await this.#bridge.waitFor(threadId, (projection) => settleVerdict(projection, run.ordinal), deadline - Date.now());
				if (verdict === undefined || verdict === "leave") return;
				// T3 0.1.14: "An explicit unsettle after the request cancels it, even on an active thread."
				if (this.#bridge.sidebar.unsettles(threadId) !== unsettles) return;
				try {
					await dispatchCommand(this.#bridge, { type: "thread.settle", commandId: `server:settle-after-run:${runId}:${attempt}`, threadId, expectedLatestRunId: verdict.latestRunId } as unknown as DispatchCommand, provenance, this.#log);
					return;
				} catch (error) {
					if (!(error instanceof CommandError)) throw error;
					// A report can start a run between the look and the settle: wait until that run shows, then look again.
					await this.#bridge.waitFor(threadId, (projection) => (byOrdinalDesc(projection.runs)[0]?.id !== verdict.latestRunId ? true : undefined), deadline - Date.now());
				}
			}
		})().catch((error: unknown) => this.#log.warn("settling a thread after its turn failed", { threadId, runId, error: (error as Error).message }));
	}

	/** `t3_queue`: a thread's queued messages, in send order. `reorder` is refused: the queue is pi-durable's inbox, whose
	 * order this host does not change. */
	async queue(
		caller: Caller,
		input: { readonly action: "list" | "read" | "edit" | "cancel" | "reorder" | "promote_to_steer"; readonly threadId?: string; readonly queuedRunId?: string; readonly text?: string; readonly beforeRunId?: string | null; readonly targetRunId?: string; readonly cursor?: number; readonly limit?: number },
	): Promise<unknown> {
		const threadId = this.#target(caller, input.threadId);
		const projection = await this.#projection(threadId);
		if (input.action === "list") {
			const runs = queuedRunsInDeliveryOrder(projection);
			const cursor = input.cursor ?? 0;
			const end = cursor + (input.limit ?? 20);
			return { items: runs.slice(cursor, end).flatMap((run) => queueEntry(projection, run.id as string, 1_000) ?? []), nextCursor: end < runs.length ? end : null };
		}
		const runId = input.queuedRunId ?? fail("invalid_request", "This action needs `queuedRunId`.");
		if (input.action === "read") return queueEntry(projection, runId, 16_000) ?? fail("invalid_request", "The queued message was not found.");
		this.#mayWrite(caller, threadId);
		switch (input.action) {
			case "edit": {
				const text = input.text ?? fail("invalid_request", "This action needs `text`.");
				return this.#command({ type: "queued-run.edit", threadId, runId, text });
			}
			case "reorder":
				return fail("invalid_request", "reorder is not supported by pi-durable-t3: the queue keeps the order messages were sent in.");
			case "promote_to_steer": {
				const targetRunId = input.targetRunId ?? fail("invalid_request", "This action needs `targetRunId`.");
				if ((latestActiveRun(projection)?.id as string | undefined) !== targetRunId) fail("invalid_request", `Run ${targetRunId} is not the running turn of thread ${threadId}.`);
				return this.#command({ type: "queued-message.promote-to-steer", threadId, queuedRunId: runId, targetRunId });
			}
			default:
				return this.#command({ type: "queued-run.cancel", threadId, runId });
		}
	}

	/**
	 * `t3_pending_request`: the question cards (`ask_user`) that wait in a thread, and an answer to one, through the same
	 * command as the card's own. An approval is not listed and not answered here (T3's words), and neither is a secret
	 * card, which is no request of T3's: both are the user's. An answer names each question by its id: T3 hands a
	 * provider's own question the answers as they come, and here the asking call would take one without them for an answer
	 * of nothing.
	 */
	async pendingRequest(caller: Caller, input: { readonly action: "list" | "read" | "respond"; readonly threadId?: string; readonly requestId?: string; readonly answers?: Readonly<Record<string, unknown>> }): Promise<unknown> {
		const threadId = this.#target(caller, input.threadId);
		if (input.action === "respond") this.#mayWrite(caller, threadId);
		const projection = await this.#projection(threadId);
		if (input.action === "list") return { requestIds: pendingQuestions(projection) };
		const requestId = input.requestId ?? fail("invalid_request", "This action needs `requestId`.");
		const answers = input.action === "read" ? {} : (input.answers ?? fail("invalid_request", "This action needs `answers`."));
		// T3's `readQuestion`.
		const request = projection.runtimeRequests.find((candidate) => candidate.id === requestId && candidate.kind === "user_input");
		const item = projection.turnItems.find((candidate) => candidate.type === "user_input_request" && candidate.requestId === requestId);
		if (request === undefined || item?.type !== "user_input_request") return fail("invalid_request", "The pending user-input request was not found.");
		if (request.status !== "pending") return fail("invalid_request", request.status === "resolved" ? "The user-input request was already answered." : `The user-input request is no longer pending (${request.status}).`);
		if (input.action === "read") return { requestId, questions: item.questions };
		const said = (answer: unknown) => (typeof answer === "string" ? answer.trim() !== "" : Array.isArray(answer) && answer.length > 0 && answer.every((each) => typeof each === "string" && each.trim() !== ""));
		const ids = item.questions.map((question) => question.id);
		if (!ids.every((id) => said(answers[id]))) fail("invalid_request", `Answer each question before sending: \`answers\` takes text, or a list of texts, under each question's id (${ids.join(", ")}).`);
		const done = await this.#command({ type: "runtime-request.respond", threadId, requestId, answers });
		// T3 resolves the request in the dispatch itself; here the asking call does, a moment after the answer woke it.
		// What the caller reads next (the list, a wait for the thread) is to be after its answer.
		await this.#bridge.waitFor(threadId, (after) => (after.runtimeRequests.some((candidate) => candidate.id === requestId && candidate.status === "pending") ? undefined : true), RESOLVE_WAIT_MS);
		return done;
	}

	/** `run_scheduled_task_now`: start a task's run; success means started, not finished. */
	async runScheduledTaskNow(caller: Caller, input: { readonly taskId: string }): Promise<{ taskId: string; threadId: string | null; link?: string; lastRunStatus: ScheduledTask["lastRunStatus"]; lastRunError: ScheduledTask["lastRunError"]; runCount: number; nextRunAt: ScheduledTask["nextRunAt"] }> {
		this.#writesEnvironment(caller);
		if (!this.#tasks().list().tasks.some((task) => task.id === input.taskId)) fail("invalid_request", "The scheduled task was not found.");
		let ran: { task: ScheduledTask; threadId: string | null };
		try {
			ran = await this.#tasks().runNow({ id: input.taskId });
		} catch (error) {
			return fail("orchestration_error", (error as Error).message);
		}
		const { task, threadId } = ran;
		return { taskId: task.id, threadId, ...(threadId === null ? {} : { link: this.#link(caller, threadId) }), lastRunStatus: task.lastRunStatus, lastRunError: task.lastRunError, runCount: task.runCount, nextRunAt: task.nextRunAt };
	}
}

/** T3's `queuedRunsInDeliveryOrder`: queued runs in the order they will be sent, a delegated completion first. */
function queuedRunsInDeliveryOrder(projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">): OrchestrationV2ThreadProjection["runs"] {
	const automatic = new Set(projection.messages.filter((message) => (message as { delegatedCompletion?: unknown }).delegatedCompletion !== undefined).map((message) => message.id));
	return projection.runs
		.filter((run) => run.status === "queued")
		.toSorted((left, right) => {
			const priority = Number(automatic.has(right.userMessageId)) - Number(automatic.has(left.userMessageId));
			const position = (run: (typeof projection.runs)[number]) => (run as { queuePosition?: number }).queuePosition ?? run.ordinal;
			return priority || position(left) - position(right) || left.ordinal - right.ordinal;
		});
}

/** T3's queue entry: a queued run's message, cut to `limit` characters. */
function queueEntry(projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">, runId: string, limit: number): { queuedRunId: string; text: string; truncated: boolean } | undefined {
	const run = projection.runs.find((candidate) => (candidate.id as string) === runId && candidate.status === "queued");
	const message = projection.messages.find((candidate) => candidate.id === run?.userMessageId);
	if (run === undefined || message === undefined) return undefined;
	const characters = Array.from(message.text);
	return { queuedRunId: run.id as string, text: characters.slice(0, limit).join(""), truncated: characters.length > limit };
}

/** T3's `SETTLE_AFTER_RUN_WAIT_MS`: how long a thread's own settle waits for its turn to end. */
const SETTLE_AFTER_RUN_WAIT_MS = 24 * 60 * 60 * 1_000;
