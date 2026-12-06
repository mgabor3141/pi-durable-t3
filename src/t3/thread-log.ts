// A thread's log as `thread_log` shows it: every message, tool call and tool result, and compaction summaries, in the
// order they were written. Reading is not searching: a tool result is shown here although search does not look in it.
// Not shown: system entries (the whole prompt), reasoning (the provider's, and sometimes encrypted), hidden blocks (what
// the host adds for the model, such as a message's context) and images. A webhook URL's token and a tool call's webhook
// signing secret are withheld, as T3's reads withhold them.
import { WITHHELD, withoutWebhookUrlToken } from "@t3tools/t3-server/webhookUrlToken";
import type { EntryRecord } from "./model-types.ts";
import { authorOf, firstMessage } from "./runs.ts";
import { textOf } from "./thread-search.ts";

/** T3 0.1.12's `withoutWebhookSigningSecret`: a tool call's webhook signing secret (`schedule_task`'s
 * `schedule.signature.secret`), withheld from a read. Here, not in `thread-ops.ts`, so that the threads
 * layer's search can use it (`agent-search.ts`) without importing the bridge. */
export function withoutWebhookSigningSecret(toolInput: unknown): unknown {
	const record = (value: unknown) => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined);
	const input = record(toolInput);
	const schedule = record(input?.["schedule"]);
	const signature = record(schedule?.["signature"]);
	if (typeof signature?.["secret"] !== "string") return toolInput;
	return { ...input, schedule: { ...schedule, signature: { ...signature, secret: WITHHELD } } };
}

/** `user`: a person's message; `prompt`: a user-role message an agent, a child's report or a scheduled task wrote;
 * `assistant`: the agent's text and tool calls; `tool`: a tool's result; `summary`: a compaction's summary. */
export type LogKind = "user" | "prompt" | "assistant" | "tool" | "summary";

/** One entry of the log, whole. `calls`: an answer's tool calls, each its tool's name and its arguments as JSON (empty
 * for a call stored without arguments). */
export interface LogEntry {
	readonly kind: LogKind;
	readonly at: number | null;
	readonly text: string;
	readonly tool?: string;
	readonly error?: true;
	readonly calls?: readonly { readonly tool: string; readonly input: string }[];
}

/** What the log shows of an entry, or `undefined` for one it does not show. */
export function logEntry(entry: EntryRecord): LogEntry | undefined {
	const message = firstMessage(entry);
	if (message === undefined || entry.kind === "pi.system") return undefined;
	const at = message.timestamp ?? null;
	const text = withoutWebhookUrlToken(textOf(message.content));
	if (entry.kind === "pi.compaction") return message.role === "user" ? { kind: "summary", at, text } : undefined;
	if (message.role === "toolResult") return { kind: "tool", at, text, tool: message.toolName, ...(message.isError === true ? { error: true as const } : {}) };
	if (message.role === "user") return text === "" ? undefined : { kind: authorOf(entry.data).createdBy === "user" ? "user" : "prompt", at, text };
	const calls = message.content.flatMap((block) => (block.type === "toolCall" ? [{ tool: block.name, input: withoutWebhookUrlToken(JSON.stringify(withoutWebhookSigningSecret(block.arguments)) ?? "") }] : []));
	if (text === "" && calls.length === 0) return undefined;
	return { kind: "assistant", at, text, ...(calls.length === 0 ? {} : { calls }) };
}
