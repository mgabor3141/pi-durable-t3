// Reading a thread's content: the agent's rich search (`agent-search.ts`) and a window of a thread's log
// (`thread-log.ts`), shared by the local thread tools (`orchestration.ts`: `thread_search`, `thread_log`) and `/mcp`'s
// `t3_thread_log`; `/mcp`'s `t3_thread_search` uses `Threads.searchThreadsForAgent` (native T3's title/message search).
// A refusal is a `ThreadReadingError`; each caller words it as its own failure (`ThreadToolError`,
// `OrchestratorMcpFailure`). A thread id that is a link naming another environment is not read here: the message names
// that environment's MCP namespace.
import { hasThreadLinks, parseThreadLinkHref } from "@t3tools/shared/threadLinks";
import type { Bridge } from "./bridge.ts";
import { noWords, onlyShortWords, QUERY_CHARS, QUERY_SHORT_WORDS, QUERY_WORDS, type SearchKind, shortWords } from "./agent-search.ts";
import type { LogEntry } from "./thread-log.ts";

/** The most characters of entries one log call returns, as T3's `t3_thread_read` caps a page at 30,000 bytes. */
export const LOG_BUDGET = 30_000;

/** A reading refused: `thread_not_found` for a thread that is not here, `invalid_request` for an argument the search
 * or the log refuses. */
export class ThreadReadingError extends Error {
	readonly code: "thread_not_found" | "invalid_request";
	constructor(code: "thread_not_found" | "invalid_request", message: string) {
		super(message);
		this.code = code;
	}
}

/** An ISO date or time a tool was given, in ms. It must start with the date: `Date.parse` also reads "December 1" or
 * "7", as some year's. */
export function dateOf(value: string | undefined): number | undefined {
	const at = value === undefined ? undefined : /^\d{4}-\d{2}-\d{2}/.test(value) ? Date.parse(value) : NaN;
	if (Number.isNaN(at)) throw new ThreadReadingError("invalid_request", `Not a date: ${value}.`);
	return at;
}

/** The environment a thread link or a web app link names (the `<environment>` of `<origin>/<environment>/<thread>`),
 * or `undefined` for an id, a link naming no environment (v1), or a URL without both an environment and a thread. */
export function linkedEnvironment(threadId: string): string | undefined {
	if (hasThreadLinks(threadId)) return parseThreadLinkHref(threadId)?.environmentId ?? undefined;
	if (!URL.canParse(threadId)) return undefined;
	const segments = new URL(threadId).pathname.split("/");
	const decode = (segment: string | undefined) => {
		try {
			return segment === undefined ? undefined : decodeURIComponent(segment);
		} catch {
			return undefined;
		}
	};
	const environment = decode(segments.at(-2));
	const thread = decode(segments.at(-1));
	return environment !== undefined && environment !== "" && thread !== undefined && thread !== "" ? environment : undefined;
}

/**
 * The message for a thread id that is not here. A thread link or web app link that names another environment is
 * answered by pointing at that environment's own MCP namespace (its MCP server) rather than this host's thread tools;
 * anything else keeps the caller's own words.
 */
export function threadNotFoundMessage(threadId: string, environmentId: string | undefined, unknown: string): string {
	const other = linkedEnvironment(threadId);
	if (environmentId === undefined || other === undefined || other === environmentId) return unknown;
	return `\`${threadId}\` names environment \`${other}\`, not this host (\`${environmentId}\`): its threads are not local here. Read them through that environment's MCP namespace — its own MCP server, whose tools take \`environmentId: "${other}"\`, e.g. \`t3_thread_read\` — not through this host's local thread tools.`;
}

/** What `logThread` reads of a bridge: the thread's record and its log, through its live head. */
type ReadingBridge = Pick<Bridge, "hasThread" | "threadRecord" | "threadLog" | "searchForAgent">;

/** One entry of the log as a window shows it: cut at `maxChars`, with `cut` telling how much did not fit. */
export interface LogWindowEntry {
	readonly entry: number;
	readonly at: string | null;
	readonly kind: LogEntry["kind"];
	readonly tool?: string;
	readonly error?: true;
	readonly text: string;
	readonly calls?: readonly { readonly tool: string; readonly input: string }[];
	readonly cut?: number;
}

/** A window of a thread's log: the entries shown, in order, and whether ones before or after it were left out. */
export interface LogWindow {
	readonly threadId: string;
	readonly title: string;
	readonly entries: LogWindowEntry[];
	readonly earlier: boolean;
	readonly later: boolean;
}

/**
 * A window of a thread's log (`thread-log.ts`): `before` entries before `at` (default: the newest entry), and the
 * entry at it with `after` more. Each text and call is cut at `maxChars`, and one call holds at most `LOG_BUDGET`
 * characters (at least one entry), as T3's thread read caps a page, filled from `at` outwards; what did not fit is
 * `earlier` or `later`.
 */
/** `thread_log`'s arguments: a thread, `at` an entry (default: the newest), how many entries around it, and how much
 * of each text. */
export interface ThreadLogInput {
	readonly threadId: string;
	readonly at?: number;
	readonly before?: number;
	readonly after?: number;
	readonly maxChars?: number;
}

export async function logThread(bridge: ReadingBridge, environmentId: string | undefined, input: ThreadLogInput): Promise<LogWindow> {
	const threadId = input.threadId;
	if (!bridge.hasThread(threadId)) throw new ThreadReadingError("thread_not_found", threadNotFoundMessage(threadId, environmentId, `No thread ${threadId}.`));
	const title = bridge.threadRecord(threadId)?.title ?? "";
	const count = (value: number | undefined, fallback: number) => Math.min(50, Math.max(0, Math.floor(value ?? fallback)));
	const [before, after] = [count(input.before, 2), count(input.after, 8)];
	const maxChars = Math.min(50_000, Math.max(1, Math.floor(input.maxChars ?? 2_000)));
	// Looking back (`after` 0), an `at` the log shows no entry at means the nearest shown before it, so paging back
	// with `at` one before the first entry shown moves on, across entries the log does not show too.
	const back = input.at === undefined || after === 0;
	const at = back ? ((await bridge.threadLog(threadId, { ...(input.at === undefined ? {} : { maxEntryId: input.at }), order: "descending" }, 1))[0]?.entry ?? input.at) : input.at;
	if (at === undefined) return { threadId, title, entries: [], earlier: false, later: false };
	// One more each way says whether there is more.
	const earlier = await bridge.threadLog(threadId, { maxEntryId: at - 1, order: "descending" }, before + 1);
	const later = await bridge.threadLog(threadId, { minEntryId: at, order: "ascending" }, after + 2);
	let total = 0;
	// An entry as shown, if it fits in what is left of the budget (the first always does).
	const fits = ({ entry, at: time, kind, tool, error, text, calls }: (typeof later)[number]): LogWindowEntry | undefined => {
		const shownCalls = calls?.map((call) => ({ tool: call.tool, input: call.input.slice(0, maxChars) }));
		const chars = Math.min(text.length, maxChars) + (shownCalls ?? []).reduce((sum, call) => sum + call.input.length, 0);
		if (total > 0 && total + chars > LOG_BUDGET) return undefined;
		total += chars;
		const cut = text.length + (calls ?? []).reduce((sum, call) => sum + call.input.length, 0) - chars;
		return { entry, at: time === null ? null : new Date(time).toISOString(), kind, ...(tool === undefined ? {} : { tool }), ...(error === undefined ? {} : { error }), text: text.slice(0, maxChars), ...(shownCalls === undefined ? {} : { calls: shownCalls }), ...(cut > 0 ? { cut } : {}) };
	};
	// From the entry asked for outwards: it, then the nearest after and before in turn. A side ends at its first entry
	// that does not fit, so what is shown has no gap.
	const [wantedBefore, wantedAfter] = [earlier.slice(0, before), later.slice(0, after + 1)];
	const [shownBefore, shownAfter]: LogWindowEntry[][] = [[], []];
	if (wantedAfter[0] !== undefined) shownAfter.push(fits(wantedAfter[0])!);
	for (let more = true; more; ) {
		more = false;
		for (const [wanted, shown] of [[wantedAfter, shownAfter], [wantedBefore, shownBefore]] as const) {
			const next = wanted[shown.length];
			if (next === undefined) continue;
			const row = fits(next);
			// This side ends here.
			if (row === undefined) wanted.length = shown.length;
			else {
				shown.push(row);
				more = true;
			}
		}
	}
	return { threadId, title, entries: [...shownBefore.reverse(), ...shownAfter], earlier: earlier.length > shownBefore.length, later: later.length > shownAfter.length };
}

/** One row of an agent's search as `searchThreads` returns it: `at` is the entry's time (ISO, or null), `entry` its id
 * (where `thread_log` opens), `hits` how many of the thread's entries matched, `tool` a tool call's tool. */
export interface FoundMatch {
	readonly threadId: string;
	readonly title: string;
	readonly snippet: string;
	readonly at: string | null;
	readonly kind: SearchKind;
	readonly tool?: string;
	readonly entry: number;
	readonly hits: number;
}

/**
 * An agent's search (`agent-search.ts`): `limit` threads (default 10, at most 50) from `offset` on; in one thread,
 * `limit` rows (default 20, at most 100). `after` and `before` are ISO dates or times. `projectId` keeps one project's
 * threads (the whole search, as if the others were not there).
 */
/** `thread_search`'s arguments: the query, one thread's rows or every thread's, one project (a search over that
 * project alone), a time range (ISO dates or times), kinds, and the page. */
export interface ThreadSearchInput {
	readonly query: string;
	readonly threadId?: string;
	readonly projectId?: string;
	readonly after?: string;
	readonly before?: string;
	readonly kinds?: readonly SearchKind[];
	readonly limit?: number;
	readonly offset?: number;
}

export async function searchThreads(bridge: ReadingBridge, environmentId: string | undefined, input: ThreadSearchInput): Promise<{ readonly matches: FoundMatch[]; readonly more: boolean }> {
	if (input.threadId !== undefined && !bridge.hasThread(input.threadId)) throw new ThreadReadingError("thread_not_found", threadNotFoundMessage(input.threadId, environmentId, `No thread ${input.threadId}.`));
	if (input.query.length > QUERY_CHARS || input.query.split(/\s+/).filter((word) => word !== "").length > QUERY_WORDS || shortWords(input.query) > QUERY_SHORT_WORDS) {
		throw new ThreadReadingError("invalid_request", `The query is too long: at most ${QUERY_WORDS} words (no more than ${QUERY_SHORT_WORDS} of them under three letters) and ${QUERY_CHARS.toLocaleString("en")} characters.`);
	}
	if (noWords(input.query)) throw new ThreadReadingError("invalid_request", "The query has no words to search.");
	if (onlyShortWords(input.query)) throw new ThreadReadingError("invalid_request", "Every word of the query is under three letters: add a longer word, or put the words in double quotes to find them as written.");
	const [after, before] = [dateOf(input.after), dateOf(input.before)];
	const [limit, most] = input.threadId === undefined ? [10, 50] : [20, 100];
	const found = await bridge.searchForAgent(input.query, {
		...(input.threadId === undefined ? {} : { threadId: input.threadId }),
		...(input.projectId === undefined ? {} : { projectId: input.projectId }),
		...(after === undefined ? {} : { after }),
		...(before === undefined ? {} : { before }),
		...(input.kinds === undefined ? {} : { kinds: input.kinds }),
		limit: Math.min(most, Math.max(1, Math.floor(input.limit ?? limit))),
		offset: Math.max(0, Math.floor(input.offset ?? 0)),
	});
	const matches = found.matches.map((match) => ({ threadId: match.threadId, title: bridge.threadRecord(match.threadId)?.title ?? "", snippet: match.snippet, at: match.at === null ? null : new Date(match.at).toISOString(), kind: match.kind, ...(match.tool === undefined ? {} : { tool: match.tool }), entry: match.entry, hits: match.hits }));
	return { matches, more: found.more };
}
