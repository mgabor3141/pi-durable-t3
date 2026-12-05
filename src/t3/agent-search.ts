// An agent's `thread_search`: this host's own tool, beside T3's search for the web app (`thread-search.ts`), which stays
// T3's. The same candidates, matcher, grades and snippets, but the agent is looking for something it can read: each
// hit names its entry (`thread_log` opens there) and its kind, a thread shows up to three hits, and the page goes on
// with `offset`.
//   matched   — word by word, as T3's (`messageMatcher`): every word of the query in one message; "in quotes": the
//               words together, as written.
//   threads   — ranked as T3 ranks an agent's matches today (`rankMessageMatches` without picks or recent use): word
//               matches first, then the grade, the thread's hits, the newest; `hits` counts a thread's matching entries.
//   rows      — up to three a thread, best first: the grade, then what a person wrote, then the newest. Rows with the
//               same snippet are one, the newest: a scheduled task that says the same thing every day is one row.
import { foldSearchQuery, messageMatcher, messageSearchTokens, rankMessageMatches } from "@t3tools/shared/paletteSearch";
import { buildSearchSnippet, type SearchCandidate } from "./thread-search.ts";

/** `user`: a person's message; `prompt`: a user-role message an agent, a child's report or a scheduled task wrote;
 * `assistant`: the agent's text. */
export type SearchKind = "user" | "prompt" | "assistant";

/** One row of an agent's search. `at`: the entry's time in ms; `hits`: how many of the thread's entries matched. */
export interface AgentSearchMatch {
	readonly threadId: string;
	readonly kind: SearchKind;
	readonly snippet: string;
	readonly at: number | null;
	readonly entry: number;
	readonly hits: number;
}

// T3's `MESSAGE_HIT_LIMIT`: the newest hits read per query.
const HIT_LIMIT = 2000;
/** The rows one thread shows. */
const THREAD_ROWS = 3;

const kindOf = (candidate: SearchCandidate): SearchKind => (candidate.source === "assistant" ? "assistant" : candidate.byAgent === true ? "prompt" : "user");

/** Search `candidates` for `query`: the threads from `offset` on, at most `limit`, each with its best rows; `more`
 * when threads are left. */
export function searchForAgent(candidates: readonly SearchCandidate[], query: string, options: { readonly limit: number; readonly offset: number }, now: number): { readonly matches: AgentSearchMatch[]; readonly more: boolean } {
	if (messageSearchTokens(query).long.length === 0) return { matches: [], more: false };
	type Hit = { readonly row: SearchCandidate; readonly quality: number; readonly snippet: string };
	const matchMessage = messageMatcher(query);
	const newest = (left: { row: SearchCandidate }, right: { row: SearchCandidate }) => (right.row.messageCreatedAt ?? -Infinity) - (left.row.messageCreatedAt ?? -Infinity) || right.row.entryId - left.row.entryId;
	const found = candidates
		.flatMap((row) => {
			const match = matchMessage(row.text);
			return match === null ? [] : [{ row, ...match }];
		})
		.sort(newest)
		.slice(0, HIT_LIMIT)
		.map(({ row, quality, offset }): Hit => ({ row, quality, snippet: buildSearchSnippet(row.text, offset) }));
	const hits = new Map<string, number>();
	for (const hit of found) hits.set(hit.row.threadId, (hits.get(hit.row.threadId) ?? 0) + 1);
	// Newest first, so the row kept of those with one snippet is the newest.
	const seen = new Set<string>();
	const byThread = new Map<string, Hit[]>();
	for (const hit of found) {
		if (seen.has(hit.snippet)) continue;
		seen.add(hit.snippet);
		const rows = byThread.get(hit.row.threadId);
		if (rows === undefined) byThread.set(hit.row.threadId, [hit]);
		else rows.push(hit);
	}
	const best = (left: Hit, right: Hit) => right.quality - left.quality || Number(kindOf(left.row) !== "user") - Number(kindOf(right.row) !== "user") || newest(left, right);
	const threads = rankMessageMatches(
		[...byThread.values()].map((rows) => {
			const top = rows.toSorted(best);
			return { rows: top.slice(0, THREAD_ROWS), quality: top[0]!.quality, hits: hits.get(top[0]!.row.threadId)!, messageCreatedAt: top[0]!.row.messageCreatedAt === null ? null : new Date(top[0]!.row.messageCreatedAt).toISOString() };
		}),
		() => ({ title: "", activityAt: null, opens: null }),
		foldSearchQuery(query),
		now,
		{ picks: false },
	);
	const page = threads.slice(options.offset, options.offset + options.limit);
	return {
		matches: page.flatMap((thread) => thread.rows.map(({ row, snippet }) => ({ threadId: row.threadId, kind: kindOf(row), snippet, at: row.messageCreatedAt, entry: row.entryId, hits: thread.hits }))),
		more: threads.length > options.offset + options.limit,
	};
}
