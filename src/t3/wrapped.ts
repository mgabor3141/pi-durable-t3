// T3's Wrapped (`server.getWrappedHistory`, v0.1.18): what happened on this machine in T3 Code's Wrapped year,
// counted from the bridge's own thread projections. No prompt text, titles, projects or unlisted model names leave.
import * as DateTime from "effect/DateTime";
import type { WrappedHistory, WrappedModel } from "@t3tools/contracts/wrapped";
import { COMPARED_FROM, WRAPPED_FROM, WRAPPED_UNTIL } from "@t3tools/shared/wrappedEveryone";
import { wrappedFamilyOf, wrappedModelName } from "@t3tools/shared/wrappedReport";
import type { Bridge } from "./bridge.ts";
import type { ModelCatalog } from "./models.ts";

const FROM = Date.parse(WRAPPED_FROM);
const UNTIL = Date.parse(WRAPPED_UNTIL);
const COMPARED = Date.parse(COMPARED_FROM);
const EFFORT_SUFFIX = /-(?:minimal|low|medium|high|xhigh|max)$/iu;

type Any = any;

/** T3's Wrapped model resolver: public names from the host's catalog, without custom-model names. */
function makeModels(catalog: ModelCatalog) {
	const names = new Map<string, string>();
	for (const provider of catalog.providers()) {
		for (const model of provider.models) {
			if (model.isCustom) continue;
			names.set(model.slug, wrappedModelName(model.name));
		}
	}
	const models: WrappedModel[] = [];
	const indexes = new Map<string, number>();
	return {
		models,
		indexOf(driver: string | null, id: string | null | undefined): number | undefined {
			if (id === null || id === undefined) return undefined;
			const name = names.get(id) ?? names.get(id.replace(EFFORT_SUFFIX, ""));
			if (name === undefined) return undefined;
			const known = indexes.get(name);
			if (known !== undefined) return known;
			indexes.set(name, models.length);
			return models.push({ name, family: wrappedFamilyOf(driver, id) }) - 1;
		},
	};
}

const millis = (at: unknown): number | undefined => {
	if (at === null || at === undefined) return undefined;
	if (typeof at === "number") return Number.isFinite(at) ? at : undefined;
	try {
		return DateTime.toEpochMillis(at as never);
	} catch {
		return undefined;
	}
};
const within = (at: number | undefined, from: number): at is number =>
	at !== undefined && at >= from && at < UNTIL;

/** `server.getWrappedHistory`: T3 0.1.18's Wrapped year from our threads. Spend is omitted (pi reports its own
 * costs rather than T3's rate table). */
export async function readWrappedHistory(bridge: Bridge, catalog: ModelCatalog): Promise<WrappedHistory> {
	const { models, indexOf } = makeModels(catalog);
	const threads = new Map<string, number>();
	const thread = (id: string) => {
		const index = threads.get(id) ?? threads.size;
		threads.set(id, index);
		return index;
	};
	const prompts: Array<WrappedHistory["prompts"][number]> = [];
	const settled: Array<WrappedHistory["settled"][number]> = [];
	const turns: Array<WrappedHistory["turns"][number]> = [];
	const tasks: Array<WrappedHistory["tasks"][number]> = [];

	const ids = bridge.threadIds();
	const projections = new Array<Any>(ids.length);
	let cursor = 0;
	const worker = async () => {
		for (;;) {
			const index = cursor++;
			if (index >= ids.length) return;
			try {
				projections[index] = (await bridge.projection(ids[index]!)).projection;
			} catch {
				projections[index] = undefined;
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(8, ids.length) }, worker));

	for (let i = 0; i < ids.length; i++) {
		const id = ids[i]!;
		const projection = projections[i] as Any | undefined;
		if (projection === undefined) continue;
		const runs = new Map<string, Any>((projection.runs as Any[]).map((run) => [run.id as string, run]));
		const settledAt = millis(projection.thread?.settledAt);
		if (within(settledAt, FROM)) settled.push([thread(id), settledAt]);

		for (const turn of (projection.providerTurns ?? []) as Any[]) {
			const startedAt = millis(turn.startedAt);
			const completedAt = millis(turn.completedAt);
			if (startedAt !== undefined && within(completedAt, COMPARED)) turns.push([thread(id), startedAt, completedAt]);
		}

		for (const task of (projection.subagents ?? []) as Any[]) {
			if (task.origin !== "app_owned") continue;
			const at = millis(task.completedAt);
			if (!within(at, FROM)) continue;
			const run = task.runId === null || task.runId === undefined ? undefined : runs.get(task.runId as string);
			const from = run === undefined ? undefined : indexOf("pi", run.modelSelection?.model);
			const to = task.model === null || task.model === undefined ? undefined : indexOf(task.driver ?? "pi", task.model);
			tasks.push({
				t: thread(id),
				at,
				...(from === undefined ? {} : { from }),
				...(to === undefined ? {} : { to }),
			});
		}

		for (const message of (projection.messages ?? []) as Any[]) {
			if (message.role !== "user" || (message.createdBy ?? "user") !== "user") continue;
			if (message.scheduledTaskId !== undefined && message.scheduledTaskId !== null) continue;
			const at = millis(message.createdAt);
			if (!within(at, FROM)) continue;
			const runId = message.runId ?? null;
			if (runId === null && /^(?:thread:)?import:/u.test(id)) continue;
			const run = runId === null ? undefined : runs.get(runId as string);
			const modelId = run?.modelSelection?.model ?? projection.thread?.modelSelection?.model ?? null;
			const m = runId !== null ? indexOf("pi", modelId) : undefined;
			const family = m === undefined ? wrappedFamilyOf("pi", String(modelId ?? "")) : models[m]!.family;
			const text = String(message.text ?? "").trimStart();
			const typed =
				!text.startsWith("/") &&
				!String(message.id ?? "").startsWith("async-answer:") &&
				((message.creationSource ?? "web") !== "server" || runId === null);
			prompts.push({
				t: thread(id),
				at,
				f: family,
				...(m === undefined ? {} : { m }),
				...(message.creationSource === "mobile" ? { phone: 1 as const } : {}),
				...(typed ? {} : { untyped: 1 as const }),
			});
		}
	}

	prompts.sort((a, b) => a.at - b.at);
	return {
		threads: [...threads.keys()],
		models,
		prompts,
		settled,
		turns,
		tasks,
	};
}
