// An agent's `thread_search` (`src/t3/agent-search.ts`), over candidates: what a hit names (its entry, its kind, the
// thread's hits), up to three rows a thread, one row for a snippet said again, paging. T3's own search for the web app
// is `thread-search.test.ts`, unchanged.
import { describe, expect, it } from "vitest";
import { searchForAgent } from "../src/t3/agent-search.ts";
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
});
