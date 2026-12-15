// Shared test harness for the threads layer: an isolated temp env (never `~/.pi`), a Harness on sqlite storage with the
// scripted faux model, and helpers to await a turn and find a head's first user entry.
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from "@earendil-works/pi-ai";
import { createRegistry, type ConversationId, type Conversation, type EnvTarget, type Extension, Harness, UserEntry } from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { Project } from "../src/config.ts";
import { Threads } from "../src/threads.ts";
import { testRegistry } from "./test-registry.ts";
import { splitTranscript } from "../src/t3/thread-view.ts";
import type { ConversationView, EntryRecord } from "../src/t3/model-types.ts";
import { ProjectRegistry } from "../src/registry.ts";
import { ServerSettingsStore } from "../src/settings.ts";
import type { BridgeConfig } from "../src/t3/config.ts";
import { createScriptedModel, type ScriptedModel } from "./fake-model.ts";

const ctx = BACKGROUND_CONTEXT;

export type ThreadsFixture = {
	readonly threads: Threads;
	readonly harness: Harness;
	readonly model: ScriptedModel;
	readonly root: string;
	readonly projects: readonly Project[];
	readonly registry: ProjectRegistry;
	/** The extensions installed on the Harness's tool registry (a restart installs them again). */
	readonly extensions: readonly Extension[];
	/** pi-durable's tool registry of the Harness: a test installs the tools a bridge gives once it has one. */
	readonly tools: ReturnType<typeof createRegistry>;
	/** The host's info lines, as `onInfo` was handed them. */
	readonly infos: { readonly message: string; readonly fields: Record<string, unknown> }[];
};

export async function makeThreads(
	options: {
		readonly projects: readonly { id: string; cwd?: string }[];
		readonly responses?: FauxResponseStep[];
		readonly tokensPerSecond?: number;
		readonly coding?: boolean;
		/** One tool call of a message after another, as an integrator may set it (pi-durable runs them side by side). */
		readonly sequential?: boolean;
		/** Extensions installed on the Harness's registry (an agent's own tools, such as the example's `subagent`). */
		readonly extensions?: readonly Extension[];
		/** Every model's context window, as the host's catalog says it (an idle compaction's cut reads it). */
		readonly contextWindow?: number;
	} = { projects: [{ id: "p" }] },
): Promise<ThreadsFixture> {
	const dir = await mkdtemp(join(tmpdir(), "pi-durable-t3-threads-"));
	if (dir.startsWith(join(homedir(), ".pi"))) throw new Error("temp root must not be under ~/.pi");
	const projects: Project[] = options.projects.map((project) => ({
		id: project.id,
		name: project.id,
		cwd: project.cwd ?? join(dir, project.id),
	}));
	for (const project of projects) await mkdir(project.cwd, { recursive: true });

	const model = createScriptedModel(options.responses ?? [], options.tokensPerSecond === undefined ? {} : { tokensPerSecond: options.tokensPerSecond });
	const registry = createRegistry();
	if (options.coding === true) registry.install(CodingTools);
	for (const extension of options.extensions ?? []) registry.install(extension);
	const storage = await openNodeSqliteStorage(join(dir, "durable.db"));
	const harness = await Harness.open(storage, {
		models: model.models,
		registry,
		...(options.coding === true ? { env: (target: EnvTarget) => new NodeExecutionEnv({ cwd: target.cwd ?? dir }) } : {}),
		// Steers go to the model together, as an integrator sets it (the README's host).
		settings: { steeringMode: "all", ...(options.sequential === true ? { toolExecution: "sequential" as const } : {}) },
	}, ctx);
	onTestFinished(async () => {
		await harness.close(ctx).catch(() => {});
		await rm(dir, { recursive: true, force: true });
	});
	// The threads layer resolves a thread's `projectId` through the registry; the test registry keeps the readable ids
	// (`"p"`, `"one"`) so a test names its project directly.
	const projectRegistry = await testRegistry(harness, projects);
	const infos: { message: string; fields: Record<string, unknown> }[] = [];
	const threads = new Threads({
		harness,
		registry: projectRegistry,
		onInfo: (message, fields) => void infos.push({ message, fields }),
		...(options.contextWindow === undefined ? {} : { contextWindowOf: () => options.contextWindow }),
	});
	return { threads, harness, model, root: dir, projects, registry: projectRegistry, extensions: options.extensions ?? [], tools: registry, infos };
}

/**
 * A create that a turn can run on: the thread's head, then the model named on it. The threads layer gives a fresh
 * thread its project's cwd and nothing else — the bridge applies the model the CLIENT names on create/launch/prompt —
 * so a test that runs a turn names it here, the way the wire does.
 */
export function createNamed(threads: Threads, harness: Harness, model: ScriptedModel): (input: { threadId: string; projectId: string; title?: string }) => Promise<Awaited<ReturnType<Threads["create"]>>> {
	return async (input) => {
		const thread = await threads.create(input);
		await (await conversation(harness, thread.head)).configure({ model: model.modelRef }, ctx);
		return thread;
	};
}

/**
 * The restart: close the harness and reopen storage + harness over the SAME directory, then hand back a fresh threads
 * layer, which adopts nothing at open. Everything the state stores has to survive is on disk, so a test that
 * reopens is testing the durable bytes, not an in-memory cache.
 */
export async function restart(f: ThreadsFixture): Promise<{ threads: Threads; harness: Harness; registry: ProjectRegistry }> {
	await f.harness.close(ctx);
	const storage = await openNodeSqliteStorage(join(f.root, "durable.db"));
	// The harness registry is pi-durable's TOOL registry (a fresh one — the scripted model needs no tools).
	const registry = createRegistry();
	for (const extension of f.extensions) registry.install(extension);
	const harness = await Harness.open(storage, { models: f.model.models, registry }, ctx);
	const projects = new ProjectRegistry(harness, { baseDir: "/" });
	await projects.load();
	return { threads: new Threads({ harness, registry: projects }), harness, registry: projects };
}

export async function conversation(harness: Harness, id: number): Promise<Conversation> {
	const found = await harness.conversation(id as ConversationId, ctx);
	if (found === undefined) throw new Error(`no conversation ${id}`);
	return found;
}

/** Wait until the conversation's ownership scope has no live task. */
export async function idle(harness: Harness, id: number): Promise<void> {
	await (await conversation(harness, id)).waitForIdle(ctx);
}

/** The first user-turn entry id in a conversation's active context (the fork point an undo targets). */
export async function firstUserEntry(harness: Harness, id: number): Promise<number> {
	const entries = (await (await conversation(harness, id)).context(ctx)).entries;
	const user = entries.find((entry) => entry.kind === UserEntry.kind);
	if (user === undefined) throw new Error(`no user entry in conversation ${id}`);
	return user.id;
}

/** A model step that starts a run and holds it open until the test releases the returned gate. */
export function gated(text: string): { readonly step: FauxResponseStep; readonly release: () => void } {
	let release = (): void => {};
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const step: FauxResponseStep = async () => {
		await gate;
		return fauxAssistantMessage(text);
	};
	return { step, release };
}

/** An errored assistant message: a run that fails via the model error path (`endRun` without draining the inbox). */
export function errored(message: string): FauxResponseStep {
	return fauxAssistantMessage("", { stopReason: "error", errorMessage: message });
}

/**
 * Model steps that answer each user turn with a `bash` call writing the turn's text into `marker.txt` (executed in the
 * conversation's env cwd), then a final "done". Context-driven, so it is order-safe across concurrent conversations.
 */
export function markerSteps(count = 8): FauxResponseStep[] {
	const step: FauxResponseStep = async (context) => {
		const last = context.messages.at(-1) as { role: string; content: unknown } | undefined;
		if (last?.role === "user") {
			const content = last.content;
			const text = typeof content === "string" ? content : textOf(content) ?? "x";
			return fauxAssistantMessage([fauxToolCall("bash", { command: `echo ${text} > marker.txt` })], { stopReason: "toolUse" });
		}
		return fauxAssistantMessage("done");
	};
	return Array.from({ length: count }, () => step);
}

function textOf(content: unknown): string | undefined {
	if (!Array.isArray(content)) return undefined;
	const block = content.find((candidate) => (candidate as { type?: string }).type === "text") as { text?: string } | undefined;
	return block?.text;
}

/** The threads store of a Bridge that is never started: a project call does not touch threads, and any other use fails. */
export function unstartedStore(): Threads {
	return new Proxy({}, { get: (_target, name) => { throw new Error("this test's bridge has no threads store (read " + String(name) + ")"); } }) as Threads;
}

/** A conversation's view as the bridge projects it: one value of a watch over the whole transcript, its entries the
 * active context (`splitTranscript`). */
export async function viewOf(harness: Harness, id: number): Promise<ConversationView> {
	const watch = await (await conversation(harness, id)).watch(ctx, { min: 1_000_000_000, max: 2_000_000_000 });
	const view = watch.value as unknown as ConversationView;
	await watch.stop();
	return { ...view, entries: splitTranscript(view.entries as unknown as EntryRecord[]).active } as ConversationView;
}

/**
 * A `Bridge`'s config for a test: loopback, a free port, nothing served, settings read from `stateDir` unless given.
 * Anything else a test is about (`messageContext`, `undo`, `scratchDir`) is passed along as it is.
 */
export function bridgeConfig(options: Pick<BridgeConfig, "stateDir" | "registry"> & Partial<BridgeConfig>): BridgeConfig {
	return { host: "127.0.0.1", port: 0, label: "t", env: new NodeExecutionEnv({ cwd: "/" }), scratchDir: undefined, tokenTtlSeconds: 60, settings: ServerSettingsStore.open(options.stateDir), corsOrigins: [], staticDir: undefined, ...options };
}

/** A log that says nothing. */
export const quietLog = { info: () => {}, warn: () => {} };
