// An agent's `thread_search`: this host's own tool, beside T3's search for the web app (`thread-search.ts`), which stays
// T3's. The same candidates, matcher, grades and snippets, but the agent is looking for something it can read: each
// hit names its entry (`thread_log` opens there) and its kind, a thread shows up to three hits, and the page goes on
// with `offset`.
//   matched   — word by word, as T3's (`messageMatcher`): every word of the query in one message; "in quotes": the
//               words together, as written, wherever the quotes stand, each phrase as T3 matches a query wholly in
//               quotes, and needed in both passes. When that finds fewer threads than asked for (rows, in one thread), entries
//               with some of the words follow, more words first: a question typed whole still finds something. Each
//               word graded as T3 grades it; no other ranking.
//   threads   — more of the words first, then as T3 ranks an agent's matches (`rankMessageMatches` without picks or
//               recent use): word matches first, then the grade, the thread's hits, the newest; `hits` counts a thread's
//               entries with its most words.
//   rows      — up to three a thread, best first: more words, the grade, then what a person wrote, then the newest. Rows with the
//               same snippet are one, the newest: a scheduled task that says the same thing every day is one row.
//   filters   — one thread (then every row of it, oldest first after more words, paged by rows), a time range, kinds.
import { foldSearchQuery, messageMatcher, messageSearchTokens, rankMessageMatches } from "@t3tools/shared/paletteSearch";
import { withoutWebhookUrlToken } from "@t3tools/t3-server/webhookUrlToken";
import type { EntryRecord } from "./model-types.ts";
import { firstMessage } from "./runs.ts";
import { buildSearchSnippet, type SearchCandidate, textOf } from "./thread-search.ts";
import { logEntry } from "./thread-log.ts";

/** `user`: a person's message; `prompt`: a user-role message an agent, a child's report or a scheduled task wrote;
 * `assistant`: the agent's text and tool calls; `summary`: a compaction's summary. */
export type SearchKind = "user" | "prompt" | "assistant" | "summary";

/** A compaction's summary, which only an agent's search looks in: T3 has no such message. */
export interface SummaryCandidate extends Omit<SearchCandidate, "source" | "messageId" | "byAgent"> {
	readonly source: "summary";
}

/** A compaction's summary as a candidate, its text as `thread_log` shows it; `undefined` for any other entry. */
export function summaryCandidate(entry: EntryRecord, threadId: string, projectId: string): SummaryCandidate | undefined {
	const message = entry.kind === "pi.compaction" ? firstMessage(entry) : undefined;
	if (message?.role !== "user") return undefined;
	return { threadId, projectId, source: "summary", text: withoutWebhookUrlToken(textOf(message.content)), messageCreatedAt: message.timestamp ?? null, entryId: entry.id };
}

/** One row of an agent's search. `at`: the entry's time in ms; `hits`: how many of the thread's entries matched;
 * `tool`: a tool call's tool. */
export interface AgentSearchMatch {
	readonly threadId: string;
	readonly kind: SearchKind;
	readonly tool?: string;
	readonly snippet: string;
	readonly at: number | null;
	readonly entry: number;
	readonly hits: number;
}

// T3's `MESSAGE_HIT_LIMIT`: the newest hits read per query.
const HIT_LIMIT = 2000;
/** The rows one thread shows. */
const THREAD_ROWS = 3;
/** The most words the any-word pass looks for: a pasted paragraph would otherwise scan every text once a word. */
const ANY_WORDS = 16;
/** The longest query searched. The every-word pass is T3's matcher on the query as typed, a scan of every text for each
 * word, a repeated one too (leaving repeats out changes T3's grades), on the host's only thread. */
export const QUERY_WORDS = 64;
export const QUERY_CHARS = 1_000;
/** The most words under three letters a query may hold: T3's matcher finds every place such a word starts a word before
 * it grades, and "a" is everywhere (63 of them took 5 s on 5.4 M characters). */
export const QUERY_SHORT_WORDS = 16;

/** A query's parts: phrases in quotes, each found as written wherever it stands, and the words around them. T3's
 * matcher takes a query wholly in quotes as one phrase (`words` is then the query as it is), and keeps a quote in the
 * middle of a query as part of its word: "connection refused" postgres would be three words with quotes. */
export function queryParts(query: string): { readonly phrases: readonly string[]; readonly words: string } {
	// T3's double quotes, curly ones too (`isExactQuery`). One phrase and nothing else is T3's own exact query.
	if (/^["“”][^"“”]*["“”]$/.test(query.trim())) return { phrases: [], words: query };
	const phrases: string[] = [];
	// Punctuation touching the quotes goes with the phrase ("…", or ("…") or "…".): left behind it would be a word
	// every hit must hold.
	const words = query.replace(/[^\s\p{L}\p{N}"“”]*["“”]([^"“”]*)["“”][^\s\p{L}\p{N}"“”]*/gu, (_quoted, phrase: string) => {
		if (phrase.trim() !== "") phrases.push(phrase.trim());
		return " ";
	});
	return { phrases, words };
}

/** A query with no words to search: empty, spaces, or only empty quotes (`""`, `" "`). */
export function noWords(query: string): boolean {
	const { phrases, words } = queryParts(query);
	return phrases.length === 0 && messageSearchTokens(words).words.length === 0;
}

/** A query of words under three letters only, not in quotes: T3 searches such a query for nothing (its index cannot),
 * which an agent would read as "not found". In quotes T3's matcher finds them as written, whole words together. */
export function onlyShortWords(query: string): boolean {
	const { phrases, words } = queryParts(query);
	const tokens = messageSearchTokens(words);
	return phrases.length === 0 && tokens.long.length === 0 && tokens.short.length > 0 && !tokens.exact;
}

/** How many of `query`'s words are under three letters, as T3's matcher tells them (two CJK characters are a word),
 * inside quotes too: `"a"` is a phrase of one short word, and as costly. */
export function shortWords(query: string): number {
	const { phrases, words } = queryParts(query);
	return [words, ...phrases].reduce((count, part) => count + messageSearchTokens(part).short.length, 0);
}

/** One of an answer's tool calls, which only an agent's search looks in: its tool's name and its arguments. */
export interface CallCandidate extends Omit<SearchCandidate, "source" | "messageId" | "byAgent"> {
	readonly source: "call";
	readonly tool: string;
}

/** How much of a call search reads: a script or a file's content can be long, and its start says what it did. */
const CALL_CHARS = 2_000;

/** An answer's tool calls as candidates, each its tool's name and its arguments as `thread_log` shows them, cut at
 * `CALL_CHARS`; none for any other entry. */
export function callCandidates(entry: EntryRecord, threadId: string, projectId: string): CallCandidate[] {
	const shown = logEntry(entry);
	if (shown?.kind !== "assistant") return [];
	// A copy of the cut: V8's slice of a long string points into the whole, which a kept slice would keep for as long as
	// the host runs (a file's content, a script). UTF-16 both ways keeps every code unit, half a pair too.
	const cut = (text: string) => Buffer.from(text.slice(0, CALL_CHARS), "utf16le").toString("utf16le");
	return (shown.calls ?? []).map((call) => ({ threadId, projectId, source: "call", tool: call.tool, text: cut(`${call.tool} ${call.input}`), messageCreatedAt: shown.at, entryId: entry.id }));
}

type Candidate = SearchCandidate | SummaryCandidate | CallCandidate;

const kindOf = (candidate: Candidate): SearchKind => (candidate.source === "call" ? "assistant" : candidate.source === "assistant" || candidate.source === "summary" ? candidate.source : "byAgent" in candidate && candidate.byAgent === true ? "prompt" : "user");

/** What a search looks in: one thread, one project, entries written at or after `after` and before `before` (ms), these kinds. */
export interface AgentSearchFilter {
	readonly threadId?: string;
	readonly projectId?: string;
	readonly after?: number;
	readonly before?: number;
	readonly kinds?: readonly SearchKind[];
}

/** Search `candidates` for `query`: the threads from `offset` on, at most `limit`, each with its best rows; with
 * `threadId`, that thread's rows from `offset` on, oldest first. `more` when some are left. */
export function searchForAgent(candidates: readonly Candidate[], query: string, options: AgentSearchFilter & { readonly limit: number; readonly offset: number }, now: number): { readonly matches: AgentSearchMatch[]; readonly more: boolean } {
	const { phrases, words: rest } = queryParts(query);
	const tokens = messageSearchTokens(rest);
	// Words under three letters alone are searched only in quotes, as written (`onlyShortWords`).
	if (tokens.long.length === 0 && phrases.length === 0 && !(tokens.exact && tokens.words.length > 0)) return { matches: [], more: false };
	// `words`: how many of the query's words the entry holds.
	type Hit = { readonly row: Candidate; readonly quality: number; readonly words: number; readonly snippet: string };
	const { threadId, projectId, after, before, kinds } = options;
	// An entry with no time is outside every range.
	const inRange = (at: number | null) => (after === undefined && before === undefined) || (at !== null && at >= (after ?? -Infinity) && at < (before ?? Infinity));
	const wanted = candidates.filter((row) => (threadId === undefined || row.threadId === threadId) && (projectId === undefined || row.projectId === projectId) && (kinds === undefined || kinds.includes(kindOf(row))) && inRange(row.messageCreatedAt));
	const newest = (left: { row: Candidate }, right: { row: Candidate }) => (right.row.messageCreatedAt ?? -Infinity) - (left.row.messageCreatedAt ?? -Infinity) || right.row.entryId - left.row.entryId;
	const pass = (match: (text: string) => { readonly quality: number; readonly offset: number; readonly words: number } | null, rows: readonly Candidate[] = wanted): Hit[] =>
		rows
			.flatMap((row) => {
				const found = match(row.text);
				return found === null ? [] : [{ row, ...found }];
			})
			// More words first, so a common word's many hits do not crowd out one with more words before the cut.
			.sort((left, right) => right.words - left.words || newest(left, right))
			.slice(0, HIT_LIMIT)
			.map(({ row, quality, words, offset }) => ({ row, quality, words, snippet: buildSearchSnippet(row.text, offset) }));
	// Each word is a scan of every kept text: a word once, and the longest `ANY_WORDS` (the most telling), in the
	// order typed among words of one length.
	const distinct = [...new Set(tokens.long)];
	const anyWords = distinct.toSorted((left, right) => Array.from(right).length - Array.from(left).length).slice(0, ANY_WORDS);
	// A phrase counts as one word.
	const total = distinct.length + phrases.length;
	// Every phrase, each as T3's matcher finds a query wholly in quotes; the first one's place starts the snippet.
	const inQuotes = phrases.map((phrase) => messageMatcher(`"${phrase}"`));
	const quoted = (text: string): { quality: number; offset: number } | null | undefined => {
		let all: { quality: number; offset: number } | undefined;
		for (const phrase of inQuotes) {
			const match = phrase(text);
			if (match === null) return null;
			all = { quality: Math.min(all?.quality ?? Infinity, match.quality), offset: all?.offset ?? match.offset };
		}
		return all;
	};
	const every = tokens.words.length === 0 ? undefined : messageMatcher(rest);
	const found = pass((text) => {
		const inQuote = quoted(text);
		const match = inQuote === null ? null : every === undefined ? inQuote! : every(text);
		if (match === null) return null;
		return { quality: Math.min(match.quality, inQuote?.quality ?? Infinity), offset: inQuote?.offset ?? match.offset, words: total };
	});
	// Too little with every word: entries with some of the words follow, more words first. Not for a query wholly in quotes.
	// Counted as shown, rows with one snippet as one; a page that is just full also asks, so `more` is true when a
	// larger page would show more.
	const enough = options.offset + options.limit;
	const shown = (hits: readonly Hit[]) => {
		const snippets = new Set(hits.map((hit) => hit.snippet));
		return threadId === undefined ? new Set(hits.filter((hit) => snippets.delete(hit.snippet)).map((hit) => hit.row.threadId)).size : snippets.size;
	};
	if (!tokens.exact && distinct.length > 1 && shown(found) <= enough) {
		const each = anyWords.map((word) => messageMatcher(word));
		// Not the entries the first pass returned. One that pass passed over may hold every word all the same (T3's
		// matcher also wants each short word to start a word, and keeps a quote as part of its word): it comes first here.
		const taken = new Set(found.map((hit) => hit.row));
		found.push(
			...pass((text) => {
				// Every phrase still: only the words around them may be missing.
				const inQuote = quoted(text);
				if (inQuote === null) return null;
				let some: { quality: number; offset: number; words: number } | null = null;
				for (const word of each) {
					const match = word(text);
					if (match === null) continue;
					if (some === null) some = { ...match, words: 0 };
					else if (match.quality > some.quality) some = { ...match, words: some.words };
					some.words += 1;
				}
				// Below every row of the first pass, even one with every word: this pass only ever adds after them, so a
				// page that ran it and one that did not agree on what both show, and paging neither repeats nor skips.
				return some === null ? null : { quality: Math.min(some.quality, inQuote?.quality ?? Infinity), offset: inQuote?.offset ?? some.offset, words: Math.min(some.words + phrases.length, total - 1) };
			}, wanted.filter((row) => !taken.has(row))),
		);
	}
	// A thread's hits are its entries with its most words, as T3 counts a thread's hits at its best grade.
	const most = new Map<string, number>();
	for (const hit of found) most.set(hit.row.threadId, Math.max(most.get(hit.row.threadId) ?? 0, hit.words));
	const hits = new Map<string, number>();
	for (const hit of found) if (hit.words === most.get(hit.row.threadId)) hits.set(hit.row.threadId, (hits.get(hit.row.threadId) ?? 0) + 1);
	// Every word first, then newest first: the row kept of those with one snippet is the newest.
	const seen = new Set<string>();
	const byThread = new Map<string, Hit[]>();
	for (const hit of found) {
		// A thread shows only its entries with its most words; one thread shows them all.
		if (seen.has(hit.snippet) || (threadId === undefined && hit.words < most.get(hit.row.threadId)!)) continue;
		seen.add(hit.snippet);
		const rows = byThread.get(hit.row.threadId);
		if (rows === undefined) byThread.set(hit.row.threadId, [hit]);
		else rows.push(hit);
	}
	const match = (hit: Hit, hits: number): AgentSearchMatch => ({ threadId: hit.row.threadId, kind: kindOf(hit.row), ...(hit.row.source === "call" ? { tool: hit.row.tool } : {}), snippet: hit.snippet, at: hit.row.messageCreatedAt, entry: hit.row.entryId, hits });
	if (threadId !== undefined) {
		const rows = (byThread.get(threadId) ?? []).toSorted((left, right) => right.words - left.words || newest(right, left));
		return { matches: rows.slice(options.offset, enough).map((hit) => match(hit, hits.get(threadId)!)), more: rows.length > enough };
	}
	const best = (left: Hit, right: Hit) => right.words - left.words || right.quality - left.quality || Number(kindOf(left.row) !== "user") - Number(kindOf(right.row) !== "user") || newest(left, right);
	const summaries = [...byThread.values()].map((rows) => {
		const top = rows.toSorted(best);
		return { rows: top.slice(0, THREAD_ROWS), words: top[0]!.words, quality: top[0]!.quality, hits: hits.get(top[0]!.row.threadId)!, messageCreatedAt: top[0]!.row.messageCreatedAt === null ? null : new Date(top[0]!.row.messageCreatedAt).toISOString() };
	});
	// Threads with more of the words first, each group ranked as T3 ranks matches.
	const threads = [...new Set(summaries.map((thread) => thread.words))]
		.sort((left, right) => right - left)
		.flatMap((words) => rankMessageMatches(summaries.filter((thread) => thread.words === words), () => ({ title: "", activityAt: null, opens: null }), foldSearchQuery(query), now, { picks: false }));
	const page = threads.slice(options.offset, enough);
	return { matches: page.flatMap((thread) => thread.rows.map((hit) => match(hit, thread.hits))), more: threads.length > enough };
}
