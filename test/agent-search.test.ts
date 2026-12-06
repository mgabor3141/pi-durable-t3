// An agent's `thread_search` (`src/t3/agent-search.ts`), over candidates: what a hit names (its entry, its kind, the
// thread's hits), up to three rows a thread, one row for a snippet said again, paging. T3's own search for the web app
// is `thread-search.test.ts`, unchanged.
import { describe, expect, it } from "vitest";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { callCandidates, searchForAgent } from "../src/t3/agent-search.ts";
import type { SearchCandidate } from "../src/t3/thread-search.ts";

const NOW = Date.parse("2026-11-20T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
let seq = 0;
const c = (over: Partial<SearchCandidate> & Pick<SearchCandidate, "threadId" | "text">): SearchCandidate => ({ projectId: "p", source: "user", messageCreatedAt: NOW - DAY + seq, entryId: ++seq, ...over });
const search = (candidates: readonly SearchCandidate[], query: string, options: Partial<Parameters<typeof searchForAgent>[2]> = {}) => searchForAgent(candidates, query, { limit: 10, offset: 0, ...options }, NOW);

describe("an agent's search", () => {
	it("a hit names its entry and kind, and how many of its thread's entries matched; a thread shows its three best", () => {
		const user = c({ threadId: "a", text: "which tea do I like" });
		const prompt = c({ threadId: "a", text: "find the tea", byAgent: true });
		const answer = c({ threadId: "a", source: "assistant", text: "jasmine tea, you said" });
		const older = c({ threadId: "a", source: "assistant", text: "more tea talk", messageCreatedAt: NOW - 9 * DAY });
		const found = search([user, prompt, answer, older, c({ threadId: "b", text: "no match here" })], "tea");
		expect(found).toEqual({
			matches: [
				{ threadId: "a", kind: "user", snippet: "which tea do I like", at: user.messageCreatedAt, entry: user.entryId, hits: 4 },
				{ threadId: "a", kind: "assistant", snippet: "jasmine tea, you said", at: answer.messageCreatedAt, entry: answer.entryId, hits: 4 },
				{ threadId: "a", kind: "prompt", snippet: "find the tea", at: prompt.messageCreatedAt, entry: prompt.entryId, hits: 4 },
			],
			more: false,
		});
	});

	it("rows with the same snippet are one, the newest", () => {
		const old = c({ threadId: "daily-1", text: "Daily report: backups ok", messageCreatedAt: NOW - 2 * DAY });
		const recent = c({ threadId: "daily-2", text: "Daily report: backups ok", messageCreatedAt: NOW - DAY });
		expect(search([old, recent], "backups").matches.map((match) => match.entry)).toEqual([recent.entryId]);
	});

	it("pages threads with offset; more says some are left", () => {
		const candidates = ["x", "y", "z"].map((threadId) => c({ threadId, text: `walrus ${threadId}` }));
		const first = search(candidates, "walrus", { limit: 2 });
		expect(first.more).toBe(true);
		const second = search(candidates, "walrus", { limit: 2, offset: 2 });
		expect(second.more).toBe(false);
		expect([...first.matches, ...second.matches].map((match) => match.threadId).toSorted()).toEqual(["x", "y", "z"]);
	});

	it("after and before keep the entries written in that time; an entry with no time is outside every range", () => {
		const old = c({ threadId: "a", text: "unraid disk", messageCreatedAt: NOW - 10 * DAY });
		const recent = c({ threadId: "a", text: "unraid parity", messageCreatedAt: NOW - DAY });
		const untimed = c({ threadId: "b", text: "unraid share", messageCreatedAt: null });
		const entries = (options: Partial<Parameters<typeof searchForAgent>[2]>) => search([old, recent, untimed], "unraid", options).matches.map((match) => match.entry).toSorted();
		expect(entries({})).toEqual([old.entryId, recent.entryId, untimed.entryId]);
		expect(entries({ after: NOW - 7 * DAY })).toEqual([recent.entryId]);
		expect(entries({ before: NOW - DAY })).toEqual([old.entryId]);
		expect(entries({ after: NOW - 10 * DAY, before: NOW - DAY })).toEqual([old.entryId]);
	});

	it("in one thread: every row, oldest first, paged by rows", () => {
		const rows = [1, 2, 3, 4, 5].map((n) => c({ threadId: "a", text: `hindsight version ${n}`, messageCreatedAt: NOW - (10 - n) * DAY }));
		const other = c({ threadId: "b", text: "hindsight version 9" });
		const first = search([...rows, other], "hindsight version", { threadId: "a", limit: 4 });
		expect(first.matches.map((match) => match.entry)).toEqual(rows.slice(0, 4).map((row) => row.entryId));
		expect(first.matches.every((match) => match.hits === 5)).toBe(true);
		expect(first.more).toBe(true);
		expect(search([...rows, other], "hindsight version", { threadId: "a", limit: 4, offset: 4 })).toMatchObject({ matches: [{ entry: rows[4]!.entryId }], more: false });
	});

	it("kinds keeps the kinds named", () => {
		const candidates = [c({ threadId: "a", text: "okapi said" }), c({ threadId: "b", text: "okapi asked", byAgent: true }), c({ threadId: "c", source: "assistant", text: "okapi answered" })];
		const kinds = (...wanted: ("user" | "prompt" | "assistant")[]) => search(candidates, "okapi", { kinds: wanted }).matches.map((match) => match.kind).toSorted();
		expect(kinds("prompt")).toEqual(["prompt"]);
		expect(kinds("user", "assistant")).toEqual(["assistant", "user"]);
	});

	it("when every word finds too few threads, entries with some of the words follow, more words first", () => {
		const two = c({ threadId: "tea", text: "Gábor a jázmin teát szereti" });
		const one = c({ threadId: "like", text: "I like the new sidebar" });
		const all = c({ threadId: "all", text: "Gábor would like tea" });
		const threads = (candidates: readonly SearchCandidate[], query: string, limit = 10) => search(candidates, query, { limit }).matches.map((match) => match.threadId);
		expect(threads([two, one], "which tea does Gabor like")).toEqual(["tea", "like"]);
		expect(threads([one, two, all], "gabor tea like")).toEqual(["all", "tea", "like"]);
		// A thread found with every word gets no rows with some of them; a full page asks for none.
		expect(search([all, c({ threadId: "all", text: "tea again" })], "gabor tea like").matches.map((match) => match.snippet)).toEqual(["Gábor would like tea"]);
		expect(threads([one, two, all], "gabor tea like", 1)).toEqual(["all"]);
		// In one thread, its rows with some of the words follow those with every word.
		expect(search([all, c({ threadId: "all", text: "tea again" })], "gabor tea like", { threadId: "all" }).matches.map((match) => match.snippet)).toEqual(["Gábor would like tea", "tea again"]);
	});

	it("words in quotes match only together, as written, with nothing for some of them", () => {
		const candidates = [c({ threadId: "a", text: "Earl Grey, hot" }), c({ threadId: "b", text: "grey skies, the earl said" })];
		expect(search(candidates, '"earl grey"').matches.map((match) => match.threadId)).toEqual(["a"]);
		expect(search(candidates, '"grey earl"').matches).toEqual([]);
	});

	it("an entry with every long word that T3's matcher passes over, for a short word or a quoted one, is found by the any-word pass", () => {
		const entry = c({ threadId: "a", text: "Hindsight version: which did you choose in the end?" });
		expect(search([entry], "which hindsight version did we choose").matches.map((match) => match.entry)).toEqual([entry.entryId]);
		const three = c({ threadId: "three", text: "the kept compaction entries" });
		const one = c({ threadId: "one", text: "compaction only" });
		// A word in quotes is needed, as written, in both passes (since quoted parts are phrases wherever they stand).
		expect(search([one, three], '"kept" compaction entries').matches.map((match) => match.threadId)).toEqual(["three"]);
	});

	it("the any-word pass ranks by words before it keeps the newest 2,000 hits", () => {
		const decision = c({ threadId: "decision", text: "alpha beta", messageCreatedAt: NOW - 30 * DAY });
		const chatter = Array.from({ length: 2_100 }, () => c({ threadId: "chatter", text: "alpha again" }));
		expect(search([decision, ...chatter], "alpha beta gamma").matches[0]).toMatchObject({ threadId: "decision", entry: decision.entryId });
	});

	it("more is true whenever a larger page would show more: a page just full of every-word threads, and one short after rows with one snippet are merged", () => {
		const every = ["e1", "e2"].map((threadId) => c({ threadId, text: `tea and cake in ${threadId}` }));
		const some = ["s1", "s2"].map((threadId) => c({ threadId, text: `tea alone in ${threadId}` }));
		const pages = (candidates: readonly SearchCandidate[], limit: number) => {
			const seen: string[] = [];
			for (let offset = 0; offset < 10; offset += limit) {
				const page = search(candidates, "tea cake", { limit, offset });
				seen.push(...page.matches.map((match) => match.threadId));
				if (!page.more) break;
			}
			return seen;
		};
		expect(search([...every, ...some], "tea cake", { limit: 2 }).more).toBe(true);
		expect(pages([...every, ...some], 1)).toEqual(pages([...every, ...some], 10));
		expect(pages([...every, ...some], 1).toSorted()).toEqual(["e1", "e2", "s1", "s2"]);
		// In one thread, by rows.
		const thread = [c({ threadId: "t", text: "tea and cake" }), c({ threadId: "t", text: "cake, tea" }), c({ threadId: "t", text: "tea" }), c({ threadId: "t", text: "more tea" })];
		expect(search(thread, "tea cake", { threadId: "t", limit: 2 }).more).toBe(true);
		// Three every-word entries, two of them the same snippet: two rows, then the threads with some of the words.
		const repeated = [c({ threadId: "r1", text: "tea and cake" }), c({ threadId: "r2", text: "tea and cake" }), c({ threadId: "r3", text: "cake with tea" })];
		expect(pages([...repeated, ...some], 2)).toHaveLength(4);
	});

	it("the any-word pass counts a word once, and looks for the 16 longest", () => {
		const tea = c({ threadId: "tea", text: "green tea" });
		const coffee = c({ threadId: "coffee", text: "black coffee" });
		// "tea" typed three times is one word: neither entry has more of the words, so the newer comes first.
		expect(search([tea, coffee], "tea tea tea coffee").matches.map((match) => match.threadId)).toEqual(["coffee", "tea"]);
		const long = Array.from({ length: 15 }, (_, n) => `longword${String.fromCharCode(97 + n)}`).join(" ");
		// 17 words: the shortest, "tea", is left out.
		expect(search([tea, coffee], `${long} tea coffee`).matches.map((match) => match.threadId)).toEqual(["coffee"]);
	});

	it("a tool call's text is its first 2,000 characters, and holds no more than those in memory", () => {
		setFlagsFromString("--expose-gc");
		const gc = runInNewContext("gc") as () => void;
		gc();
		const before = process.memoryUsage().heapUsed;
		const kept = Array.from({ length: 100 }, (_, n) => callCandidates({ id: n, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "toolCall", id: "c", name: "write", arguments: { content: String(n).padEnd(200_000, "x") } }] }] }, "t", "p"));
		gc();
		const grown = process.memoryUsage().heapUsed - before;
		expect(kept.flat().map((candidate) => candidate.text.length)).toEqual(Array.from({ length: 100 }, () => 2_000));
		// 100 arguments of 200,000 characters: about 20 MB if each kept text held its whole arguments.
		expect(grown).toBeLessThan(5_000_000);
	});

	it("paging neither repeats nor skips when an entry the every-word pass passed over holds every long word (review 2, A)", () => {
		const query = "which version did we choose";
		const pageAll = (candidates: readonly SearchCandidate[], limit: number, extra: Partial<Parameters<typeof searchForAgent>[2]> = {}) => {
			const keys: string[] = [];
			for (let offset = 0; offset < 80; offset += limit) {
				const page = search(candidates, query, { ...extra, limit, offset });
				keys.push(...page.matches.map((match) => `${match.threadId}#${match.entry}`));
				if (!page.more) break;
			}
			return keys;
		};
		// Three threads with every word, older; F with every long word but "you" for "we", newer; four with one word.
		for (const [every, other] of [
			[(n: number) => `which version did we choose ${n}`, "which version did you choose"],
			[(n: number) => `whichever versions didn't we chooser ${n}`, "which version did you choose"],
		] as const) {
			const candidates = [...[0, 1, 2].map((n) => c({ threadId: `E${n}`, text: every(n), messageCreatedAt: NOW - 10 * DAY + n })), c({ threadId: "F", text: other, messageCreatedAt: NOW - DAY })];
			candidates.push(...[0, 1, 2, 3].map((n) => c({ threadId: `S${n}`, text: `which one ${n}`, messageCreatedAt: NOW - 20 * DAY + n })));
			const whole = search(candidates, query, { limit: 50 }).matches.map((match) => `${match.threadId}#${match.entry}`);
			expect(whole.findIndex((key) => key.startsWith("F#")), "after every thread with every word").toBe(3);
			for (const limit of [1, 2, 3, 4]) expect(pageAll(candidates, limit), `limit ${limit}`).toEqual(whole);
		}
		// In one thread, by rows.
		const one = [0, 1, 2].map((n) => c({ threadId: "t", text: `which version did we choose ${n}`, messageCreatedAt: NOW - 10 * DAY + n }));
		one.push(c({ threadId: "t", text: "which version did you choose", messageCreatedAt: NOW - 20 * DAY }));
		one.push(...[0, 1, 2].map((n) => c({ threadId: "t", text: `which one ${n}`, messageCreatedAt: NOW - 30 * DAY + n })));
		const whole = search(one, query, { threadId: "t", limit: 100 }).matches.map((match) => `${match.threadId}#${match.entry}`);
		expect(whole[3], "the any-word rows after the every-word ones").toBe(`t#${one[3]!.entryId}`);
		for (const limit of [1, 2, 3]) expect(pageAll(one, limit, { threadId: "t" }), `one thread, limit ${limit}`).toEqual(whole);
	});

	it("words under three letters in quotes are found as written, whole words together; one alone where a word starts with it", () => {
		const ci = c({ threadId: "ci", text: "the CI CD pipeline failed" });
		const apart = c({ threadId: "apart", text: "CI is green, CD is not" });
		const inside = c({ threadId: "inside", text: "decide on cicd" });
		expect(search([ci, apart, inside], '"ci cd"').matches.map((match) => match.threadId)).toEqual(["ci"]);
		// T3's matcher: a short word only narrows, so one alone in quotes is found where a word starts with it.
		expect(search([ci, apart, inside], '"ci"').matches.map((match) => match.threadId).toSorted()).toEqual(["apart", "ci", "inside"]);
		expect(search([ci, apart, inside], "ci cd").matches).toEqual([]);
	});

	it("a part in quotes is an exact phrase wherever it stands, the rest ordinary words; every phrase is needed in both passes", () => {
		const hit = c({ threadId: "hit", text: "postgres says: Connection refused on 5432" });
		const apart = c({ threadId: "apart", text: "the connection was refused by postgres" });
		const other = c({ threadId: "other", text: "connection refused by redis" });
		const threads = (query: string, candidates: readonly SearchCandidate[] = [hit, apart, other]) => search(candidates, query).matches.map((match) => match.threadId);
		expect(threads('"connection refused" postgres')).toEqual(["hit"]);
		expect(threads('postgres "connection refused"')).toEqual(["hit"]);
		expect(search([hit], '"connection refused" postgres').matches[0]!.snippet).toBe("postgres says: Connection refused on 5432");
		// With too few every-word threads, entries with every phrase and some of the other words follow; never one without a phrase.
		expect(threads('"connection refused" postgres redis').toSorted()).toEqual(["hit", "other"]);
		// Two phrases, and one of words under three letters.
		expect(threads('"connection refused" "on 5432"')).toEqual(["hit"]);
		expect(threads("“connection refused” postgres")).toEqual(["hit"]);
		expect(threads('"earl grey" hot', [c({ threadId: "tea", text: "Earl Grey, hot" }), c({ threadId: "cold", text: "grey earl, hot" })])).toEqual(["tea"]);
	});

	it("punctuation touching the quotes goes with the phrase (review 4, R1)", () => {
		const hit = c({ threadId: "hit", text: "postgres error: Connection refused on 5432" });
		const other = c({ threadId: "other", text: "redis error: connection refused" });
		const threads = (query: string) => search([hit, other], query).matches.map((match) => match.threadId);
		for (const query of ['"connection refused", postgres', '("connection refused") postgres', "postgres (“connection refused”)"]) expect(threads(query), query).toEqual(["hit"]);
		// "error:" is a word of its own, held by both; the full stop goes with the phrase.
		expect(threads('postgres error: "connection refused".')[0]).toBe("hit");
		expect(search([c({ threadId: "json", text: 'got {"error": "timeout"} back' })], '{"error":"timeout"}').matches.map((match) => match.threadId)).toEqual(["json"]);
	});
});
