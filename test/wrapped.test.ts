// T3 0.1.18's Wrapped (`server.getWrappedHistory`): the year read from our projections, with no prompt text or
// private model names sent.
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vitest";
import type { Bridge } from "../src/t3/bridge.ts";
import { ModelCatalog } from "../src/t3/models.ts";
import { readWrappedHistory } from "../src/t3/wrapped.ts";

const at = (iso: string) => DateTime.makeUnsafe(Date.parse(iso));

describe("Wrapped history", () => {
	it("counts prompts, settled threads, compared turns and delegated tasks from the projections", async () => {
		const catalog = new ModelCatalog(async () => [
			{ provider: "claude", modelId: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", thinkingLevels: [], contextWindow: 200_000 },
		]);
		await catalog.refresh();
		const model = "claude/claude-sonnet-4-5";
		const projection = {
			thread: {
				id: "t",
				settledAt: at("2026-12-02T10:00:00.000Z"),
				modelSelection: { model },
			},
			runs: [{ id: "r1", modelSelection: { model } }],
			providerTurns: [
				{ startedAt: at("2026-11-25T09:00:00.000Z"), completedAt: at("2026-11-25T09:05:00.000Z") },
				{ startedAt: at("2026-11-01T09:00:00.000Z"), completedAt: at("2026-11-01T09:05:00.000Z") },
			],
			subagents: [
				{ origin: "app_owned", runId: "r1", driver: "pi", model, completedAt: at("2026-12-03T12:00:00.000Z") },
			],
			messages: [
				{ id: "m1", role: "user", createdBy: "user", creationSource: "mobile", runId: "r1", text: "hello", createdAt: at("2026-12-01T08:00:00.000Z") },
				{ id: "m2", role: "user", createdBy: "agent", runId: "r1", text: "from an agent", createdAt: at("2026-12-01T09:00:00.000Z") },
				{ id: "m3", role: "user", createdBy: "user", creationSource: "web", runId: "r1", text: "/compact", createdAt: at("2026-12-01T10:00:00.000Z") },
				{ id: "m4", role: "user", createdBy: "user", creationSource: "web", runId: "r1", text: "after the year", createdAt: at("2026-12-26T10:00:00.000Z") },
			],
		};
		const bridge = {
			threadIds: () => ["t"],
			projection: async () => ({ projection }),
		} as unknown as Bridge;
		const history = await readWrappedHistory(bridge, catalog);
		expect(history.threads).toEqual(["t"]);
		expect(history.models).toEqual([{ name: "Sonnet 4.5", family: "claude" }]);
		expect(history.prompts).toEqual([
			{ t: 0, at: Date.parse("2026-12-01T08:00:00.000Z"), f: "claude", m: 0, phone: 1 },
			{ t: 0, at: Date.parse("2026-12-01T10:00:00.000Z"), f: "claude", m: 0, untyped: 1 },
		]);
		expect(history.settled).toEqual([[0, Date.parse("2026-12-02T10:00:00.000Z")]]);
		expect(history.turns).toEqual([[0, Date.parse("2026-11-25T09:00:00.000Z"), Date.parse("2026-11-25T09:05:00.000Z")]]);
		expect(history.tasks).toEqual([{ t: 0, at: Date.parse("2026-12-03T12:00:00.000Z"), from: 0, to: 0 }]);
		expect("spend" in history).toBe(false);
	});
});
