// Automations are deterministic programs: a manifest and codemode or bash steps. This module reads and validates them
// from the workflows folder in the execution environment. The bridge's engine snapshots a definition when a run starts,
// so editing a file never changes a live run.
import { createHash } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { parseTimeOfDay } from "./schedule.ts";

export type AutomationStep = {
	readonly name: string;
	readonly tool: "codemode" | "bash";
	/** The codemode source, or the bash program, captured when the definition was loaded. */
	readonly source: string;
	readonly timeoutMs: number;
	readonly retries: number;
	readonly retryDelayMs: number;
	readonly cwd?: string;
};

export type AutomationTrigger =
	| { readonly type: "every"; readonly id: string; readonly everyMs: number }
	| { readonly type: "daily"; readonly id: string; readonly timeOfDay: string; readonly weekdays?: readonly number[] }
	| {
			readonly type: "webhook";
			readonly id: string;
			readonly name: string;
			readonly secret?: string;
			readonly signatureHeader?: string;
			readonly signaturePrefix?: string;
	  };

export type LoadedAutomation = {
	readonly name: string;
	readonly version: number;
	readonly enabled: boolean;
	readonly folder: string;
	readonly folderPath: string;
	/** The project id or folder path the manifest names, for step working directories and new threads. */
	readonly project?: string;
	/** An explicit working folder for steps, overriding the project's folder. */
	readonly cwd?: string;
	readonly start: string;
	readonly steps: readonly AutomationStep[];
	readonly triggers: readonly AutomationTrigger[];
	readonly hash: string;
};

export type AutomationDefinitionError = { readonly file: string; readonly error: string };

export type LoadedAutomations = {
	readonly directory: string | undefined;
	readonly automations: readonly LoadedAutomation[];
	readonly errors: readonly AutomationDefinitionError[];
};

/** Names a workflow, project or hook can use in a URL; the route quotes it too. */
export const AUTOMATION_NAME = /^[A-Za-z0-9._-]+$/;

function validUrlName(name: string): boolean {
	return AUTOMATION_NAME.test(name) && name !== "." && name !== "..";
}

/** A positive duration: a number of milliseconds, or words such as `"1 day"`, `"2 hours"`, `"500ms"`. */
export function parseDuration(value: unknown, label: string): number {
	if (typeof value === "number") {
		if (!Number.isFinite(value) || value <= 0) throw new Error(`${label} needs a positive number of milliseconds.`);
		return Math.floor(value);
	}
	if (typeof value !== "string") throw new Error(`${label} needs a duration such as "5 minutes".`);
	const match = /^\s*([0-9]+(?:\.[0-9]+)?)\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?)\s*$/i.exec(value);
	if (match === null) throw new Error(`${label} is not a duration: ${JSON.stringify(value)}`);
	const n = Number(match[1]);
	const unit = match[2]!.toLowerCase();
	const factor = unit === "ms" || unit.startsWith("millisecond") ? 1 : unit === "s" || unit.startsWith("sec") ? 1_000 : unit === "m" || unit.startsWith("min") ? 60_000 : unit === "h" || unit.startsWith("hr") || unit.startsWith("hour") ? 3_600_000 : 86_400_000;
	if (!Number.isFinite(n) || n <= 0) throw new Error(`${label} needs a positive duration.`);
	return Math.max(1, Math.floor(n * factor));
}

/** A manifest trigger's stable key (within the automation) and schedule math. */
export function triggerKey(trigger: AutomationTrigger): string {
	if (trigger.type === "every") return `every:${trigger.everyMs}`;
	if (trigger.type === "daily") return `daily:${trigger.timeOfDay}:${(trigger.weekdays ?? []).join(",")}`;
	return `webhook:${trigger.name}`;
}

/** The next due time (ms) after `from` (ms), or null for webhooks. */
export function nextTriggerDue(trigger: AutomationTrigger, from: number): number | null {
	if (trigger.type === "every") return from + trigger.everyMs;
	if (trigger.type === "webhook") return null;
	const time = parseTimeOfDay(trigger.timeOfDay);
	if (time === null) return null;
	const weekdays = trigger.weekdays === undefined || trigger.weekdays.length === 0 ? null : new Set(trigger.weekdays);
	for (let offset = 0; offset <= 7; offset += 1) {
		const candidate = new Date(from);
		candidate.setDate(candidate.getDate() + offset);
		candidate.setHours(time.hour, time.minute, 0, 0);
		if (candidate.getTime() <= from) continue;
		if (weekdays !== null && !weekdays.has(candidate.getDay())) continue;
		return candidate.getTime();
	}
	return null;
}

/** T3's grace for a fixed-time schedule missed while the server was off: more than ten minutes late is skipped. */
export const DAILY_GRACE_MS = 10 * 60_000;

/** The daily slot that `now` is no more than the grace past, if any — a server back after a multi-day outage can still
 * run today's on-time slot instead of only skipping the old one. */
export function currentDailySlot(trigger: AutomationTrigger, now: number): number | null {
	if (trigger.type !== "daily") return null;
	const slot = nextTriggerDue(trigger, now - DAILY_GRACE_MS - 1);
	return slot !== null && slot <= now && now - slot <= DAILY_GRACE_MS ? slot : null;
}

function plainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(file: string, message: string): never {
	throw new Error(`${file}: ${message}`);
}

function requireName(value: unknown, file: string, what: string): string {
	if (typeof value !== "string" || value.trim() === "") fail(file, `${what} needs a non-empty name.`);
	return value.trim();
}

function safeRelative(file: string, path: string): string {
	if (path.startsWith("/") || path.split("/").some((part) => part === "..")) fail(file, `script file must stay inside its automation folder: ${path}`);
	return path;
}

function requireFileScript(value: Record<string, unknown>, file: string, tool: string): { readonly kind: "file"; readonly path: string } | { readonly kind: "inline"; readonly text: string } {
	const fromFile = value.file;
	const inline = tool === "codemode" ? value.source : value.command;
	if (fromFile !== undefined) {
		if (typeof fromFile !== "string" || fromFile.trim() === "") fail(file, "file needs a path.");
		if (inline !== undefined) fail(file, `give file or ${tool === "codemode" ? "source" : "command"}, not both.`);
		return { kind: "file", path: safeRelative(file, fromFile.trim()) };
	}
	if (typeof inline !== "string" || inline.trim() === "") fail(file, `${tool} step needs source${tool === "bash" ? " or command" : ""} or a file.`);
	return { kind: "inline", text: inline };
}

/** Read every automation folder below `workflowsDir`. Invalid files are reported and skipped, never half-loaded. */
export async function loadAutomations(env: ExecutionEnv, workflowsDir: string | undefined, context: Context): Promise<LoadedAutomations> {
	const errors: AutomationDefinitionError[] = [];
	if (workflowsDir === undefined || workflowsDir.trim() === "") return { directory: undefined, automations: [], errors: [{ file: "", error: "workflowsDir is not configured" }] };
	const absolute = await env.absolutePath(workflowsDir, context);
	if (!absolute.ok) return { directory: workflowsDir, automations: [], errors: [{ file: workflowsDir, error: absolute.error.message }] };
	const directory = absolute.value;
	const exists = await env.exists(directory, context);
	if (!exists.ok) return { directory, automations: [], errors: [{ file: directory, error: exists.error.message }] };
	if (!exists.value) return { directory, automations: [], errors: [] };
	const listed = await env.listDir(directory, context);
	if (!listed.ok) return { directory, automations: [], errors: [{ file: directory, error: listed.error.message }] };
	const automations: LoadedAutomation[] = [];
	const seen = new Map<string, string>();
	for (const entry of listed.value.filter((candidate) => candidate.kind === "directory").toSorted((a, b) => a.name.localeCompare(b.name))) {
		const folderPath = `${directory.replace(/\/+$/, "")}/${entry.name}`;
		const manifestPath = `${folderPath}/automation.json`;
		const file = `${entry.name}/automation.json`;
		let manifestText: string;
		try {
			const read = await env.readTextFile(manifestPath, context);
			if (!read.ok) {
				if (read.error.code !== "not_found") errors.push({ file, error: `cannot read automation.json: ${read.error.message}` });
				continue;
			}
			manifestText = read.value;
		} catch (error) {
			errors.push({ file, error: `cannot read automation.json: ${error instanceof Error ? error.message : String(error)}` });
			continue;
		}
		try {
			let raw: unknown;
			try {
				raw = JSON.parse(manifestText);
			} catch (error) {
				fail(file, `not JSON: ${error instanceof Error ? error.message : String(error)}`);
			}
			if (!plainObject(raw)) fail(file, "the manifest must be a JSON object.");
			const name = requireName(raw.name, file, "automation");
			if (!validUrlName(name)) fail(file, `automation name ${JSON.stringify(name)} needs letters, digits, '.', '_' or '-', and cannot be "." or "..".`);
			if (seen.has(name)) fail(file, `automation ${JSON.stringify(name)} is already defined in ${seen.get(name)}`);
			const version = raw.version === undefined ? 1 : raw.version;
			if (typeof version !== "number" || !Number.isInteger(version) || version < 1) fail(file, "version must be a positive integer.");
			const enabled = raw.enabled === undefined ? true : raw.enabled;
			if (typeof enabled !== "boolean") fail(file, "enabled must be true or false.");
			const project = raw.project === undefined ? undefined : requireName(raw.project, file, "project");
			const cwd = raw.cwd === undefined ? undefined : requireName(raw.cwd, file, "cwd");
			if (!Array.isArray(raw.steps) || raw.steps.length === 0) fail(file, "steps must be a non-empty array.");
			const steps: AutomationStep[] = [];
			for (const candidate of raw.steps) {
				if (!plainObject(candidate)) fail(file, "each step must be an object.");
				const stepName = requireName(candidate.name, file, "step");
				if (steps.some((step) => step.name === stepName)) fail(file, `step name ${JSON.stringify(stepName)} is used twice.`);
				const tool = candidate.tool;
				if (tool !== "codemode" && tool !== "bash") fail(file, `step ${JSON.stringify(stepName)}: tool must be "codemode" or "bash".`);
				const timeoutMs = candidate.timeoutMs === undefined ? 30_000 : parseDuration(candidate.timeoutMs, `step ${JSON.stringify(stepName)} timeoutMs`);
				const retries = candidate.retries === undefined ? 0 : candidate.retries;
				if (typeof retries !== "number" || !Number.isInteger(retries) || retries < 0) fail(file, `step ${JSON.stringify(stepName)}: retries must be a non-negative integer.`);
				const retryDelayMs = candidate.retryDelayMs === undefined ? 1_000 : parseDuration(candidate.retryDelayMs, `step ${JSON.stringify(stepName)} retryDelayMs`);
				const stepCwd = candidate.cwd === undefined ? undefined : requireName(candidate.cwd, file, `step ${JSON.stringify(stepName)} cwd`);
				const script = requireFileScript(candidate, file, tool);
				let text: string;
				if (script.kind === "file") {
					const read = await env.readTextFile(`${folderPath}/${script.path}`, context);
					if (!read.ok) fail(file, `step ${JSON.stringify(stepName)}: cannot read ${script.path}: ${read.error.message}`);
					text = read.value;
				} else {
					text = script.text;
				}
				steps.push({ name: stepName, tool, source: text, timeoutMs, retries, retryDelayMs, ...(stepCwd === undefined ? {} : { cwd: stepCwd }) });
			}
			const start = raw.start === undefined ? steps[0]!.name : requireName(raw.start, file, "start");
			if (!steps.some((step) => step.name === start)) fail(file, `start names no step: ${JSON.stringify(start)}`);
			const triggers: AutomationTrigger[] = [];
			if (raw.triggers !== undefined) {
				if (!Array.isArray(raw.triggers)) fail(file, "triggers must be an array.");
				const hookNames = new Set<string>();
				for (const candidate of raw.triggers) {
					if (!plainObject(candidate)) fail(file, "each trigger must be an object.");
					if (candidate.type === "every") {
						triggers.push({ type: "every", id: `every:${parseDuration(candidate.every, "trigger every")}`, everyMs: parseDuration(candidate.every, "trigger every") });
					} else if (candidate.type === "daily") {
						const timeOfDay = typeof candidate.time === "string" ? candidate.time.trim() : "";
						if (parseTimeOfDay(timeOfDay) === null) fail(file, `daily trigger time must be HH:MM, not ${JSON.stringify(candidate.time)}.`);
						const weekdays = candidate.weekdays === undefined ? undefined : candidate.weekdays;
						if (weekdays !== undefined) {
							if (!Array.isArray(weekdays) || weekdays.some((day) => !Number.isInteger(day) || day < 0 || day > 6)) fail(file, "daily weekdays must be 0 (Sunday) to 6 (Saturday).");
						}
						triggers.push({ type: "daily", id: `daily:${timeOfDay}:${(weekdays as readonly number[] | undefined ?? []).join(",")}`, timeOfDay, ...(weekdays === undefined ? {} : { weekdays: weekdays as readonly number[] }) });
					} else if (candidate.type === "webhook") {
						const hookName = requireName(candidate.name, file, "webhook trigger");
						if (!validUrlName(hookName)) fail(file, `webhook name ${JSON.stringify(hookName)} needs letters, digits, '.', '_' or '-', and cannot be "." or "..".`);
						if (hookNames.has(hookName)) fail(file, `webhook name ${JSON.stringify(hookName)} is used twice.`);
						hookNames.add(hookName);
						const secret = candidate.secret === undefined ? undefined : candidate.secret;
						if (secret !== undefined && (typeof secret !== "string" || secret === "")) fail(file, `webhook ${JSON.stringify(hookName)} secret must be a non-empty string.`);
						const signatureHeader = candidate.signatureHeader;
						if (signatureHeader !== undefined && (typeof signatureHeader !== "string" || signatureHeader.trim() === "")) fail(file, `webhook ${JSON.stringify(hookName)} signatureHeader must be a non-empty string.`);
						const signaturePrefix = candidate.signaturePrefix;
						if (signaturePrefix !== undefined && typeof signaturePrefix !== "string") fail(file, `webhook ${JSON.stringify(hookName)} signaturePrefix must be a string.`);
						triggers.push({
							type: "webhook",
							id: `webhook:${hookName}`,
							name: hookName,
							...(secret === undefined ? {} : { secret }),
							...(signatureHeader === undefined ? {} : { signatureHeader: signatureHeader as string }),
							...(signaturePrefix === undefined ? {} : { signaturePrefix: signaturePrefix as string }),
						});
					} else fail(file, `unknown trigger type: ${JSON.stringify(candidate.type)}`);
				}
			}
			seen.set(name, file);
			const snapshot = { name, version, enabled, project, cwd, start, steps, triggers };
			const hash = createHash("sha256").update(JSON.stringify(snapshot)).digest("hex").slice(0, 16);
			automations.push({ ...snapshot, folder: entry.name, folderPath, hash });
		} catch (error) {
			errors.push({ file, error: error instanceof Error ? error.message : String(error) });
		}
	}
	return { directory, automations, errors };
}

export function definitionSummary(automation: LoadedAutomation): Record<string, unknown> {
	return {
		name: automation.name,
		version: automation.version,
		enabled: automation.enabled,
		hash: automation.hash,
		project: automation.project ?? null,
		cwd: automation.cwd ?? null,
		start: automation.start,
		steps: automation.steps.map((step) => ({ name: step.name, tool: step.tool, timeoutMs: step.timeoutMs, retries: step.retries })),
		triggers: automation.triggers.map((trigger) => triggerSummary(trigger)),
	};
}

export function triggerSummary(trigger: AutomationTrigger): Record<string, unknown> {
	if (trigger.type === "every") return { type: "every", everyMs: trigger.everyMs };
	if (trigger.type === "daily") return { type: "daily", timeOfDay: trigger.timeOfDay, weekdays: trigger.weekdays ?? null };
	return { type: "webhook", name: trigger.name, signed: trigger.secret !== undefined };
}

/** What a step result controls, parsed out of the JSON object; the raw object is kept as the value passed to the next step. */
export type StepResult = {
	/** The whole JSON object the script gave, including any extra keys it used for its own output. */
	readonly raw: Record<string, JsonValue>;
	readonly state?: JsonValue;
	readonly wake?: {
		readonly prompt: string;
		readonly threadId?: string;
		readonly project?: string;
		readonly title?: string;
		readonly await?: boolean;
		readonly model?: string;
		readonly mode?: "start" | "queue" | "steer";
	};
	readonly wait?: { readonly signal?: string; readonly timeout?: number };
	readonly next?: string;
	readonly skip?: string;
};

/** Validate a script's JSON result. Returns the parsed control data; throws for a malformed envelope. */
export function validateStepResult(raw: unknown, steps: readonly AutomationStep[], file: string): StepResult {
	if (!plainObject(raw)) throw new Error(`${file}: a step result must be a JSON object.`);
	const value = raw as Record<string, JsonValue>;
	const result: { raw: Record<string, JsonValue>; state?: JsonValue; wake?: NonNullable<StepResult["wake"]>; wait?: NonNullable<StepResult["wait"]>; next?: string; skip?: string } = { raw: value };
	if (value.skip !== undefined) {
		if (typeof value.skip !== "string") throw new Error(`${file}: skip must be a string.`);
		if (value.wake !== undefined || value.wait !== undefined || value.next !== undefined) throw new Error(`${file}: skip cannot be combined with wake, wait or next.`);
		result.skip = value.skip;
		return result;
	}
	if (value.next !== undefined) {
		if (typeof value.next !== "string" || !steps.some((step) => step.name === value.next)) throw new Error(`${file}: next names no step: ${JSON.stringify(value.next)}`);
		result.next = value.next;
	}
	if (value.wake !== undefined) {
		const wake = value.wake;
		if (!plainObject(wake)) throw new Error(`${file}: wake must be an object.`);
		const prompt = wake.prompt;
		if (typeof prompt !== "string" || prompt.trim() === "") throw new Error(`${file}: wake.prompt must be a non-empty string.`);
		if (wake.threadId !== undefined && (typeof wake.threadId !== "string" || wake.threadId === "")) throw new Error(`${file}: wake.threadId must be a non-empty string.`);
		if (wake.project !== undefined && (typeof wake.project !== "string" || wake.project === "")) throw new Error(`${file}: wake.project must be a non-empty string.`);
		if (wake.title !== undefined && typeof wake.title !== "string") throw new Error(`${file}: wake.title must be a string.`);
		if (wake.await !== undefined && typeof wake.await !== "boolean") throw new Error(`${file}: wake.await must be true or false.`);
		if (wake.model !== undefined && typeof wake.model !== "string") throw new Error(`${file}: wake.model must be a provider/model string.`);
		if (wake.mode !== undefined && !["start", "queue", "steer"].includes(String(wake.mode))) throw new Error(`${file}: wake.mode must be start, queue or steer.`);
		if (wake.threadId !== undefined) {
			if (wake.project !== undefined || wake.title !== undefined || wake.model !== undefined) throw new Error(`${file}: wake.project, wake.title and wake.model shape a new thread; drop them when wake.threadId continues one.`);
		} else if (wake.mode !== undefined) {
			throw new Error(`${file}: wake.mode applies to continuing wake.threadId, not a new thread.`);
		}
		result.wake = {
			prompt: prompt.trim(),
			...(wake.threadId === undefined ? {} : { threadId: wake.threadId }),
			...(wake.project === undefined ? {} : { project: wake.project }),
			...(wake.title === undefined ? {} : { title: wake.title }),
			...(wake.await === undefined ? {} : { await: wake.await }),
			...(wake.model === undefined ? {} : { model: wake.model }),
			...(wake.mode === undefined ? {} : { mode: wake.mode as "start" | "queue" | "steer" }),
		};
	}
	if (value.state !== undefined) result.state = value.state as JsonValue;
	if (value.wait !== undefined) {
		const wait = value.wait;
		if (!plainObject(wait)) throw new Error(`${file}: wait must be an object.`);
		const signal = wait.signal;
		if (signal !== undefined && (typeof signal !== "string" || signal.trim() === "")) throw new Error(`${file}: wait.signal must be a non-empty string.`);
		const timeout = wait.timeout === undefined ? undefined : parseDuration(wait.timeout, "wait.timeout");
		if (signal === undefined && timeout === undefined) throw new Error(`${file}: wait needs signal or timeout.`);
		result.wait = { ...(signal === undefined ? {} : { signal: signal.trim() }), ...(timeout === undefined ? {} : { timeout }) };
	}
	return result;
}
