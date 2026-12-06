// The thread tools, for an agent that runs in the same process as the bridge (`orchestration.ts`): `thread_prompt`,
// `thread_wait`, `thread_read`, `thread_search`, `thread_log`, `thread_list`, `thread_cancel`. A call acts as the thread its own
// conversation is the head of. Writes are safe to replay after a crash: a call without a `clientRequestId` uses its own
// call id, so a replay is answered with what the first run did.
import { OrchestratorMcpFailure } from "@t3tools/contracts";
import type { Context } from "@earendil-works/chord/context";
import { defineExtension, type Extension, type ToolRegistration } from "@earendil-works/pi-durable";
import * as Schema from "effect/Schema";
import { OrchestratorToolkit, ProjectToolkit, ThreadToolkit } from "./mcp-toolkit.ts";

/** What T3's descriptions leave unsaid about this host, added to the agent's tools. */
const PROJECT_CREATE_NOTE = "Here a project needs `workspaceRoot` (no git repositories are made), and has only a title and a folder.";
const QUEUE_NOTE = "Here `reorder` is refused: the queue keeps the order messages were sent in.";
/** T3's schema leaves the answers' shape open (a provider's question tool sets it); here it is `ask_user`'s. */
const ANSWERS_NOTE = "Here `answers` holds each question's answer under its `id` (from read): an option's label, a list of labels where several may be chosen, or your own words.";
/** T3 0.1.11 returns a task's `webhookUrl` from its creation only; its own description says so in words that would change
 * the first sentence (`mcp-toolkit.ts`). */
const SCHEDULE_NOTE = "Only the creation returns `webhookUrl`; a list or an update leaves it out, and the user can copy it from Settings.";
const PROJECT_UPDATE_NOTE =
	"Here a project has only a title and a folder. A new `workspaceRoot` points the project at another folder: no files move, and the project's existing threads keep running in the folder they started in.";
import { advertisedJsonSchema } from "./t3-server.ts";
import type { ThreadOps } from "./thread-ops.ts";
import type { Bridge } from "./bridge.ts";
import { MAX_ACTIVE_CHILDREN, MAX_DEPTH, type Orchestration, ThreadToolError } from "./orchestration.ts";
import type { Report } from "./reports.ts";
import { arr, bool, int, nullable, num, opt, str, type Schema as ToolSchema, union } from "@earendil-works/pi-schema";
import { literal, object } from "./schema.ts";

type Callers = readonly ("model" | "tools")[];
type Api = { readonly conversationId: number; readonly taskId: unknown; readonly callId: string };

const PROMPT = `Prompt a thread and, by default, wait for its answer. Start a new thread with "new" (a child of yours: it nests under your thread, and you can prompt it again later), or name an existing "threadId" to follow up. The answer is the activity's report: every message that entered it, how many tool calls it took, and the final response; "verdict" is active when the wait ran out. A child of yours that asks a question is blocked until you answer, so it ends the wait too (active, with "pendingRequestIds"): answer with t3_pending_request, or ask the user first; the report of its work is sent when that settles. While you do not wait for it, you get a message about its question instead. With wait: false it returns at once, and when the work settles its report is posted into your thread: into your current turn if you are working, or starting your next turn if you are idle. Work settles once its thread is idle and has heard back from the children it started itself. When a person writes to a child of yours that has finished, you get the report of that work too. Reports that settle before you have read the first join it, in one message: fan out several, end your turn, and they arrive together. A report you collect with thread_wait or thread_read is not posted, or is taken back if it is still waiting for you. "mode": auto (start, or queue behind running work), followUp (queue), steer (redirect running work), notify (add the message to its context without starting work). With "fork", a new thread has your history up to your last finished turn. Threads nest at most ${MAX_DEPTH} deep, and at most ${MAX_ACTIVE_CHILDREN} of your children work at once.`;
const WAIT =
	'Wait until threads settle and get their reports, with the worst verdict among them. A thread that is not working answers with its latest exchange at once. A child of yours that asks a question is blocked until you answer, so it ends the whole wait (its report is active, with "pendingRequestIds"): answer with t3_pending_request, or ask the user first, and wait again. Waiting never affects the threads.';
const READ = "Read a thread's exchanges (the prompt, the messages that entered it, its tool-call count and answer), newest last; your own thread when no threadId is named, back past any compaction. last: how many (default 1); before: an exchange number, to page back. Reading never starts anything.";
const SEARCH =
	'Search every thread\'s messages (full text). Also what was done: tool calls, and compaction summaries. A word matches words that start with it; threads with every word come first, then those with some; "in quotes" is an exact phrase wherever it stands, and every hit has it. Up to three hits a thread, each with its time, kind and `entry`: read around it with thread_log. threadId: every hit in one thread. after/before: ISO dates. Lexical: try the other language and other words before giving up.';
const LOG =
	"Read a thread's log around a point: messages, tool calls and tool results in order, as written. at: an `entry` from thread_search (default: the newest); before/after: how many entries around it; maxChars: per entry. Page back with at: the first entry shown − 1 and after: 0; forward with at: the last + 1 and before: 0. Reading never starts anything.";
const LIST = 'List threads, newest first. parent: "self" lists your children. before/after: ISO dates, by last activity; page with before.';
const CANCEL = "Stop a thread's work, its queued messages and (by default) its children's work. You will not get reports for threads you stopped.";

const prompt = object({
	threadId: opt(str({ description: "The thread to prompt. Omit with new." })),
	new: opt(
		object({
			title: opt(str()),
			model: opt(str({ description: "provider/model; default: yours" })),
			fork: opt(bool({ description: "Start with your history instead of only the message" })),
		}),
	),
	message: str(),
	mode: opt(union([literal("auto"), literal("followUp"), literal("steer"), literal("notify")])),
	wait: opt(bool({ description: "Default true" })),
	timeoutMs: opt(num({ description: "Wait at most this long (default: until it settles); the work goes on, and its report is sent later" })),
	notify: opt(bool({ description: "Post the report into your thread when the work settles. Default: when not waiting" })),
	clientRequestId: opt(str()),
});
const wait = object({ threadIds: arr(str(), { minItems: 1, maxItems: 20 }), timeoutMs: opt(num({ description: "Default: until they settle" })) });
const read = object({ threadId: opt(str()), last: opt(num()), before: opt(num()) });
const searchKind = union([literal("user"), literal("prompt"), literal("assistant"), literal("summary")]);
const search = object({ query: str(), threadId: opt(str()), after: opt(str()), before: opt(str()), kinds: opt(arr(searchKind)), limit: opt(num()), offset: opt(num()) });
const log = object({ threadId: str(), at: opt(num()), before: opt(num()), after: opt(num()), maxChars: opt(num()) });
const list = object({
	parent: opt(str({ description: 'A thread id, or "self"' })),
	status: opt(union([literal("active"), literal("idle")])),
	projectId: opt(str()),
	before: opt(str()),
	after: opt(str()),
	limit: opt(num()),
});
const cancel = object({ threadId: str(), cascade: opt(bool({ description: "Default true" })) });

// What each tool's text holds, as the value a script gets (`reportJson`, `Orchestration`'s results).
const verdict = union([literal("completed"), literal("interrupted"), literal("failed"), literal("active")]);
const reportOutput = object({ threadId: str(), title: str(), runId: nullable(str()), verdict, toolCalls: int(), truncated: bool(), report: str(), pendingRequestIds: opt(arr(str())) });
// A prompt that did not wait has no report.
const promptOutput = object({ threadId: str(), notify: bool(), title: opt(str()), runId: opt(nullable(str())), verdict: opt(verdict), toolCalls: opt(int()), truncated: opt(bool()), report: opt(str()), pendingRequestIds: opt(arr(str())) });
const waitOutput = object({ verdict, reports: arr(reportOutput) });
const readOutput = object({ threadId: str(), title: str(), text: str(), earlier: int(), oldestOrdinal: nullable(int()) });
const searchOutput = object({
	matches: arr(object({ threadId: str(), title: str(), snippet: str(), at: nullable(str()), kind: searchKind, tool: opt(str()), entry: int(), hits: int() })),
	more: bool(),
});
const logEntryOutput = object({
	entry: int(),
	at: nullable(str()),
	kind: union([literal("user"), literal("prompt"), literal("assistant"), literal("tool"), literal("summary")]),
	tool: opt(str()),
	error: opt(bool()),
	text: str(),
	calls: opt(arr(object({ tool: str(), input: str() }))),
	cut: opt(int()),
});
const logOutput = object({ threadId: str(), title: str(), entries: arr(logEntryOutput), earlier: bool(), later: bool() });
const listOutput = object({ threads: arr(object({ threadId: str(), title: str(), parentThreadId: nullable(str()), status: str(), updatedAt: str(), createdAt: str(), lastMessage: nullable(str()) })) });
const cancelOutput = object({ stopped: arr(str()) });

/** The output schema T3's `/mcp` lists for a tool: effect's `McpServer` (`toolJsonSchema`) of its success schema. */
function outputJsonSchema(schema: Schema.Top): object {
	const document = Schema.toJsonSchemaDocument(schema, { onExcessProperty: "ignore" });
	// effect resolves a root that is a reference; none of T3's tools here has one.
	if (typeof document.schema.$ref === "string") throw new Error(`An output schema whose root is a reference (${document.schema.$ref}) is not supported`);
	return Object.keys(document.definitions).length === 0 ? document.schema : { ...document.schema, $defs: document.definitions };
}

const reportJson = (entry: Report) => ({
	threadId: entry.threadId,
	title: entry.title,
	runId: entry.runId,
	verdict: entry.verdict,
	toolCalls: entry.toolCalls,
	truncated: entry.truncated,
	report: entry.text,
	...(entry.pendingRequestIds === undefined ? {} : { pendingRequestIds: entry.pendingRequestIds }),
});

/** The thread tools, as one extension. `callers`: who may call them (default: the model and scripts). */
export function threadToolsExtension(bridge: Bridge, orchestration: Orchestration, options: { readonly callers?: Callers; readonly ops?: ThreadOps } = {}): Extension {
	const callers = options.callers ?? ["model", "tools"];
	// A call's Stop arrives on `context.abortSignal`; a wait passes it on, so a stopped run does not wait for its child.
	// `output`: the schema of the value, which a script gets as an object; the text is that value as JSON. An error has
	// only its text, which a script's call rejects with.
	const tool = <I>(name: string, description: string, parameters: ToolSchema, writes: boolean, run: (caller: string | undefined, input: I, api: Api, signal: AbortSignal | undefined) => Promise<unknown> | unknown, output: object): ToolRegistration =>
		({
			name,
			description,
			parameters,
			structuredOutputSchema: output,
			callers,
			replay: "safe",
			async execute(args: unknown, api: Api, context: Context) {
				const answer = (value: unknown, isError = false) => {
					const text = JSON.stringify(value);
					return { output: [{ type: "text" as const, text }], ...(isError ? { isError: true } : { structuredOutput: JSON.parse(text) }) };
				};
				try {
					const input = { ...(args as Record<string, unknown>) };
					if (writes && input.clientRequestId === undefined) input.clientRequestId = `call:${String(api.taskId)}:${api.callId}`;
					const caller = await bridge.threadIdForConversation(api.conversationId);
					return answer(await run(caller, input as I, api, context.abortSignal));
				} catch (error) {
					if (error instanceof ThreadToolError) return answer({ error: error.message }, true);
					throw error;
				}
			},
		}) as unknown as ToolRegistration;
	const tools = [
		tool<Parameters<Orchestration["prompt"]>[1]>("thread_prompt", PROMPT, prompt, true, async (caller, input, _api, signal) => {
			const result = await orchestration.prompt(caller, input, signal);
			return { threadId: result.threadId, notify: result.notify, ...(result.report === undefined ? {} : reportJson(result.report)) };
		}, promptOutput),
		tool<{ threadIds: string[]; timeoutMs?: number }>("thread_wait", WAIT, wait, false, async (caller, input, _api, signal) => {
			const result = await orchestration.wait(caller, input.threadIds, input.timeoutMs, signal);
			return { verdict: result.verdict, reports: result.reports.map(reportJson) };
		}, waitOutput),
		tool<{ threadId?: string; last?: number; before?: number }>("thread_read", READ, read, false, (caller, input) => orchestration.read(caller, input), readOutput),
		tool<Parameters<Orchestration["search"]>[0]>("thread_search", SEARCH, search, false, (_caller, input) => orchestration.search(input), searchOutput),
		tool<Parameters<Orchestration["log"]>[0]>("thread_log", LOG, log, false, (_caller, input) => orchestration.log(input), logOutput),
		tool<Parameters<Orchestration["list"]>[1]>("thread_list", LIST, list, false, (caller, input) => ({ threads: orchestration.list(caller, input) }), listOutput),
		tool<{ threadId: string; cascade?: boolean }>("thread_cancel", CANCEL, cancel, true, (caller, input) => orchestration.cancel(caller, input.threadId, input.cascade ?? true), cancelOutput),
	];
	// T3's tools for scheduled tasks, projects and organizing threads, with T3's names, descriptions and schemas (the
	// same operations `/mcp` serves).
	const ops = options.ops;
	if (ops !== undefined) {
		const t3Tools: Record<string, { readonly writes: boolean; readonly run: (caller: { threadId?: string }, input: never) => unknown; readonly note?: string }> = {
			schedule_task: { writes: true, run: (caller, input) => ops.scheduleTask(caller, input), note: SCHEDULE_NOTE },
			list_scheduled_tasks: { writes: false, run: (caller, input) => ops.listScheduledTasks(caller, input) },
			delete_scheduled_task: { writes: false, run: (caller, input) => ops.deleteScheduledTask(caller, input) },
			t3_project_list: { writes: false, run: (caller, input) => ops.projectList(caller, input) },
			t3_project_read: { writes: false, run: (caller, input) => ops.projectRead(caller, input) },
			t3_project_create: { writes: false, run: (caller, input) => ops.projectCreate(caller, input), note: PROJECT_CREATE_NOTE },
			t3_project_update: { writes: false, run: (caller, input) => ops.projectUpdate(caller, input), note: PROJECT_UPDATE_NOTE },
			t3_project_delete: { writes: false, run: (caller, input) => ops.projectDelete(caller, input) },
			run_scheduled_task_now: { writes: false, run: (caller, input) => ops.runScheduledTaskNow(caller, input) },
			t3_thread_update: { writes: true, run: (caller, input) => ops.update(caller, input) },
			t3_thread_organize: { writes: false, run: (caller, input) => ops.organize(caller, input) },
			t3_pending_request: { writes: false, run: (caller, input) => ops.pendingRequest(caller, input), note: ANSWERS_NOTE },
			t3_queue: { writes: false, run: (caller, input) => ops.queue(caller, input), note: QUEUE_NOTE },
		};
		const contracts: Record<string, (typeof OrchestratorToolkit.tools)[keyof typeof OrchestratorToolkit.tools] | (typeof ProjectToolkit.tools)[keyof typeof ProjectToolkit.tools] | (typeof ThreadToolkit.tools)[keyof typeof ThreadToolkit.tools]> = {
			...OrchestratorToolkit.tools,
			...ProjectToolkit.tools,
			...ThreadToolkit.tools,
		};
		for (const [name, operation] of Object.entries(t3Tools)) {
			const contract = contracts[name]!;
			const decode = Schema.decodeUnknownSync(Schema.toCodecJson(contract.parametersSchema as Schema.Top) as never);
			const encode = Schema.encodeUnknownSync(Schema.toCodecJson(contract.successSchema as Schema.Top) as never);
			tools.push(
				tool<Record<string, unknown>>(name, operation.note === undefined ? (contract.description ?? name) : `${contract.description ?? name} ${operation.note}`, advertisedJsonSchema(contract) as unknown as ToolSchema, operation.writes, async (caller, input) => {
					let decoded: unknown;
					try {
						decoded = decode(input);
					} catch (error) {
						throw new ThreadToolError((error as Error).message);
					}
					try {
						return encode(await operation.run(caller === undefined ? {} : { threadId: caller }, decoded as never));
					} catch (error) {
						if (error instanceof OrchestratorMcpFailure) throw new ThreadToolError(`${error.code}: ${error.message}`);
						throw error;
					}
				}, outputJsonSchema(contract.successSchema as Schema.Top)),
			);
		}
	}
	return defineExtension({ name: "thread-tools", tools });
}
