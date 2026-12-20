// Runs one deterministic automation step: a codemode program in pi-codemode's QuickJS sandbox (with bash/read/write
// tools), or a bash program through the execution environment. No model is reachable from here; a step's JSON result is
// what can ask the engine to wake a thread.
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { CodemodeSandbox, type CodemodeTool } from "@earendil-works/pi-codemode";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { AutomationStep } from "./automation-definition.ts";

export interface ScriptContext {
	readonly runId: string;
	readonly automation: string;
	readonly step: string;
	readonly occurrence: number;
	readonly trigger: JsonValue;
	readonly input: JsonValue;
	readonly state: JsonValue;
	readonly previous: JsonValue;
	readonly model: JsonValue;
	readonly wait: JsonValue;
	readonly cwd: string;
}

export class StepFailure extends Error {}

const OUTPUT_LIMIT = 1_000_000;
const MEMORY_LIMIT = 128 * 1024 * 1024;
const TOOL_TIMEOUT_MS = 30_000;

function plainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function automationEnv(context: ScriptContext, contextPath: string): Record<string, string> {
	return {
		CLAW_AUTOMATION: context.automation,
		CLAW_AUTOMATION_RUN_ID: context.runId,
		CLAW_AUTOMATION_STEP: context.step,
		CLAW_AUTOMATION_OCCURRENCE: String(context.occurrence),
		CLAW_AUTOMATION_CWD: context.cwd,
		CLAW_AUTOMATION_CONTEXT: contextPath,
	};
}

function scriptContextJson(context: ScriptContext): Record<string, JsonValue> {
	return {
		runId: context.runId,
		automation: context.automation,
		step: context.step,
		occurrence: context.occurrence,
		trigger: context.trigger,
		input: context.input,
		state: context.state,
		previous: context.previous,
		model: context.model,
		wait: context.wait,
	};
}

/** Write the full step context to a temp file instead of repeating JSON in env vars (1 MiB webhook bodies would hit
 * Linux's argument/env size limits). */
async function withContextFile(env: ExecutionEnv, context: Context, script: ScriptContext, run: (path: string) => Promise<{ output: string; stdout: string; stderr: string; exitCode: number; truncated: boolean }>): Promise<{ output: string; stdout: string; stderr: string; exitCode: number; truncated: boolean }> {
	const created = await env.createTempFile({ prefix: "claw-automation-", suffix: ".json" }, context);
	if (!created.ok) throw new StepFailure(`could not create the step context file: ${created.error.message}`);
	const path = created.value;
	try {
		const written = await env.writeFile(path, JSON.stringify(scriptContextJson(script)), context);
		if (!written.ok) throw new StepFailure(`could not write the step context file: ${written.error.message}`);
		return await run(path);
	} finally {
		await env.remove(path, { force: true }, context).catch(() => {});
	}
}

function workspacePath(cwd: string, path: string): string {
	return path.startsWith("/") ? path : `${cwd.replace(/\/+$/, "")}/${path}`;
}

async function shell(
	env: ExecutionEnv,
	command: string,
	options: { readonly cwd: string; readonly timeoutMs: number; readonly script: ScriptContext },
	context: Context,
): Promise<{ output: string; stdout: string; stderr: string; exitCode: number; truncated: boolean }> {
	return await withContextFile(env, context, options.script, async (contextPath) => {
		let output = "";
		let stdout = "";
		let stderr = "";
		let truncated = false;
		const append = (stream: "stdout" | "stderr", text: string) => {
			if (output.length < OUTPUT_LIMIT) {
				const room = OUTPUT_LIMIT - output.length;
				output += text.slice(0, room);
				if (text.length > room) truncated = true;
			}
			if (stream === "stdout" && stdout.length < OUTPUT_LIMIT) stdout += text.slice(0, OUTPUT_LIMIT - stdout.length);
			if (stream === "stderr" && stderr.length < OUTPUT_LIMIT) stderr += text.slice(0, OUTPUT_LIMIT - stderr.length);
		};
		const run = await env.exec(command, {
			cwd: options.cwd,
			env: automationEnv(options.script, contextPath),
			inheritEnv: true,
			timeout: options.timeoutMs,
			onOutput: (text, _context, info) => append(info.stream, text),
		}, context);
		if (!run.ok) throw new StepFailure(`could not run the command (${run.error.code}): ${run.error.message}`);
		return { output, stdout, stderr, exitCode: run.value.exitCode, truncated };
	});
}

function parseJsonResult(stdout: string, label: string): Record<string, JsonValue> {
	const trimmed = stdout.trim();
	if (trimmed === "") return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch (error) {
		throw new StepFailure(`${label} printed invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (!plainObject(parsed)) throw new StepFailure(`${label} must print a JSON object, not ${Array.isArray(parsed) ? "an array" : typeof parsed}.`);
	return parsed as Record<string, JsonValue>;
}

async function runBashStep(step: AutomationStep, script: ScriptContext, env: ExecutionEnv, context: Context): Promise<Record<string, JsonValue>> {
	const run = await shell(env, step.source, { cwd: script.cwd, timeoutMs: step.timeoutMs, script }, context);
	if (run.stdout.length >= OUTPUT_LIMIT) throw new StepFailure("the step's stdout is too large for a JSON result");
	if (run.exitCode !== 0) {
		const detail = (run.stderr.trim() || run.output.trim()).slice(0, 20_000);
		throw new StepFailure(`bash step exited with code ${run.exitCode}${detail === "" ? "" : `: ${detail}`}`);
	}
	return parseJsonResult(run.stdout, "the bash step");
}

function requireString(value: unknown, what: string): string {
	if (typeof value !== "string" || value.trim() === "") throw new StepFailure(`${what} must be a non-empty string`);
	return value;
}

async function runCodemodeStep(step: AutomationStep, script: ScriptContext, env: ExecutionEnv, context: Context, signal: AbortSignal): Promise<Record<string, JsonValue>> {
	const bash: CodemodeTool = {
		name: "bash",
		description: "Run a shell command in the automation's folder; returns output and the exit code.",
		async execute(args) {
			if (!plainObject(args)) throw new StepFailure("bash takes { command }");
			const command = requireString(args.command, "command");
			const cwd = args.cwd === undefined ? script.cwd : workspacePath(script.cwd, requireString(args.cwd, "cwd"));
			const timeoutMs = args.timeout === undefined ? TOOL_TIMEOUT_MS : Number(args.timeout);
			if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new StepFailure("timeout must be a positive number of milliseconds");
			const run = await shell(env, command, { cwd, timeoutMs, script }, context);
			return { output: run.output, exitCode: run.exitCode, ...(run.truncated ? { truncated: true } : {}) };
		},
	};
	const read: CodemodeTool = {
		name: "read",
		description: "Read a text file; a relative path is in the automation's folder.",
		async execute(args) {
			if (!plainObject(args)) throw new StepFailure("read takes { path }");
			const path = workspacePath(script.cwd, requireString(args.path, "path"));
			const result = await env.readTextFile(path, context);
			if (!result.ok) throw new StepFailure(`cannot read ${path}: ${result.error.message}`);
			return result.value;
		},
	};
	const write: CodemodeTool = {
		name: "write",
		description: "Write a text file; a relative path is in the automation's folder.",
		async execute(args) {
			if (!plainObject(args)) throw new StepFailure("write takes { path, content }");
			const path = workspacePath(script.cwd, requireString(args.path, "path"));
			if (typeof args.content !== "string") throw new StepFailure("content must be a string");
			const result = await env.writeFile(path, args.content, context);
			if (!result.ok) throw new StepFailure(`cannot write ${path}: ${result.error.message}`);
			return { path };
		},
	};
	const listDir: CodemodeTool = {
		name: "listDir",
		description: "List a folder; a relative path is in the automation's folder.",
		async execute(args) {
			if (!plainObject(args)) throw new StepFailure("listDir takes { path }");
			const path = workspacePath(script.cwd, requireString(args.path, "path"));
			const result = await env.listDir(path, context);
			if (!result.ok) throw new StepFailure(`cannot list ${path}: ${result.error.message}`);
			return result.value.map((entry) => ({ name: entry.name, kind: entry.kind }));
		},
	};
	const sandbox = new CodemodeSandbox({ tools: [bash, read, write, listDir], timeoutMs: step.timeoutMs, memoryLimitBytes: MEMORY_LIMIT });
	try {
		const store: Record<string, JsonValue> = {
			input: script.input,
			state: script.state,
			previous: script.previous,
			model: script.model,
			wait: script.wait,
			trigger: script.trigger,
			runId: script.runId,
			automation: script.automation,
			step: script.step,
			occurrence: script.occurrence,
		};
		const prefix = [
			"const input = load(\"input\");",
			"const state = load(\"state\");",
			"const previous = load(\"previous\");",
			"const model = load(\"model\");",
			"const wait = load(\"wait\");",
			"const trigger = load(\"trigger\");",
			"const runId = load(\"runId\");",
			"const automation = load(\"automation\");",
			"const step = load(\"step\");",
			"const occurrence = load(\"occurrence\");",
		].join("\n");
		const result = await sandbox.execute(`${prefix}\n${step.source}`, { store, signal, timeoutMs: step.timeoutMs });
		if (!result.ok) throw new StepFailure(`codemode step failed (${result.error.kind}): ${result.error.message}`);
		let value: unknown = result.value === undefined ? {} : result.value;
		if (!plainObject(value)) throw new StepFailure(`codemode step must return a JSON object, not ${Array.isArray(value) ? "an array" : typeof value}`);
		const writtenState = result.storeWrites.set["state"];
		if (writtenState !== undefined && !("state" in value)) value = { ...value, state: writtenState };
		return value as Record<string, JsonValue>;
	} finally {
		await sandbox.close();
	}
}

/** Run a step and return its JSON result object; throws StepFailure on a failed step or malformed output. */
export async function runAutomationStep(step: AutomationStep, script: ScriptContext, env: ExecutionEnv, context: Context, signal: AbortSignal): Promise<Record<string, JsonValue>> {
	if (step.tool === "bash") return runBashStep(step, script, env, context);
	return runCodemodeStep(step, script, env, context, signal);
}
