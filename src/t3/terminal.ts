// T3's integrated terminals (`terminal.*`, v0.1.18's terminal RPCs): real shells in pseudo-terminals on this host,
// keyed by thread and client-chosen terminal id, with retained history and a metadata feed. It mirrors the wire behavior
// T3's web/desktop clients use: open/attach/observe/write/resize/clear/close, snapshot then live events, and summaries.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawn as spawnPty, type IPty } from "node-pty";
import {
	retainTerminalSnapshotHistory,
	type TerminalAttachInput,
	type TerminalAttachStreamEvent,
	type TerminalClearInput,
	type TerminalCloseInput,
	TerminalCwdNotDirectoryError as TerminalCwdNotDirectoryErrorClass,
	TerminalCwdNotFoundError as TerminalCwdNotFoundErrorClass,
	TerminalCwdStatError as TerminalCwdStatErrorClass,
	TerminalNotRunningError,
	type TerminalMetadataStreamEvent,
	type TerminalObserveInput,
	type TerminalOpenInput,
	type TerminalResizeInput,
	type TerminalSessionSnapshot,
	type TerminalSessionStatus,
	type TerminalSummary,
	type TerminalWriteInput,
	TerminalProcessChangedError,
	TerminalResizeError,
	TerminalSessionLookupError,
	TerminalWriteError,
} from "@t3tools/contracts/terminal";
import { getTerminalLabel } from "@t3tools/shared/terminalLabels";
import type { Logger } from "./logging.ts";
import type { TerminalBackend, TerminalBackendInput, TerminalBackendProcess, TerminalCwdCheck } from "./terminal-backend.ts";

const MAX_HISTORY_BYTES = 512 * 1024;
const PERSIST_DEBOUNCE_MS = 250;
const DEFAULT_COLS = 120;
const DEFAULT_ROWS = 30;
const ENV_BLOCKLIST = new Set([
	"PORT",
	"ELECTRON_RENDERER_PORT",
	"ELECTRON_RUN_AS_NODE",
	"TMUX",
	"TMUX_PANE",
	"STY",
	"WINDOW",
	"ZELLIJ",
	"ZELLIJ_SESSION_NAME",
	"ZELLIJ_PANE_ID",
]);

type Listener = (event: TerminalAttachStreamEvent) => void;
type MetadataListener = (event: TerminalMetadataStreamEvent) => void;

interface Session {
	readonly key: string;
	readonly threadId: string;
	readonly terminalId: string;
	cwd: string;
	worktreePath: string | null;
	status: TerminalSessionStatus;
	pid: number | null;
	process: TerminalBackendProcess | null;
	history: string;
	eventSequence: number;
	sessionGeneration: string;
	cols: number;
	rows: number;
	exitCode: number | null;
	exitSignal: number | null;
	updatedAt: string;
	error: string | undefined;
	stopOnSettle: boolean;
	runtimeEnv: Record<string, string>;
	listeners: Set<Listener>;
	persistTimer: NodeJS.Timeout | undefined;
	/** Bumped whenever the backend process is replaced or stopped; stale callbacks are ignored. */
	generation: number;
}

const sessionKey = (threadId: string, terminalId: string) => `${threadId}\u0000${terminalId}`;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const isoNow = () => new Date().toISOString();

function trimHistory(history: string): string {
	if (Buffer.byteLength(history, "utf8") <= MAX_HISTORY_BYTES) return history;
	let start = history.length - MAX_HISTORY_BYTES;
	// Prefer a clean line/escape boundary; histories are text, and a dropped escape at the cut would replay badly.
	const newline = history.indexOf("\n", start);
	if (newline !== -1 && newline - start < 8_192) start = newline + 1;
	return history.slice(start);
}

function spawnEnvironment(base: NodeJS.ProcessEnv, runtime: Record<string, string>, threadId: string): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(base)) {
		if (value === undefined) continue;
		const upper = key.toUpperCase();
		if (upper.startsWith("T3CODE_") || upper.startsWith("VITE_") || ENV_BLOCKLIST.has(upper)) continue;
		env[key] = value;
	}
	for (const [key, raw] of Object.entries(runtime)) {
		const value = raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw === "~" ? homedir() : raw;
		env[key] = value;
	}
	env.TERM_PROGRAM = "t3code";
	env.TERM_PROGRAM_VERSION = "0.1.18";
	env.T3CODE_THREAD_ID = threadId;
	if (!env.COLORTERM && runtime.COLORTERM === undefined) env.COLORTERM = "truecolor";
	const fishKey = Object.keys(env).find((key) => key.toLowerCase() === "fish_features") ?? "fish_features";
	const fish = env[fishKey];
	if (!fish?.includes("query-term")) env[fishKey] = fish ? `${fish},no-query-term` : "no-query-term";
	env.TERM = "xterm-256color";
	return env;
}

interface ShellCandidate {
	readonly shell: string;
	readonly args: string[];
}

function shellCandidate(command: string): ShellCandidate | null {
	const trimmed = command.trim();
	if (trimmed === "") return null;
	const base = trimmed.split(/[\\/]/).at(-1)?.toLowerCase() ?? trimmed.toLowerCase();
	if (process.platform === "win32" && (base === "pwsh.exe" || base === "powershell.exe")) {
		return { shell: trimmed, args: ["-NoLogo", "-NoExit", "-Command", "[Console]::OutputEncoding = $OutputEncoding = [System.Text.UTF8Encoding]::new()"] };
	}
	if (process.platform === "win32" && (base === "bash.exe" || base === "bash")) return { shell: trimmed, args: ["--login", "-i"] };
	if (base === "zsh") return { shell: trimmed, args: process.platform === "darwin" ? ["-l", "-o", "nopromptsp"] : ["-o", "nopromptsp"] };
	if (process.platform === "darwin" && base === "bash") return { shell: trimmed, args: ["-l"] };
	return { shell: trimmed, args: [] };
}

function shellCandidates(env: NodeJS.ProcessEnv): ShellCandidate[] {
	const requested = [env.T3CODE_TERMINAL_SHELL, process.env.T3CODE_TERMINAL_SHELL, env.SHELL, process.env.SHELL];
	const list = process.platform === "win32"
		? [...requested, "pwsh.exe", "powershell.exe", env.ComSpec, "cmd.exe"]
		: [...requested, "/bin/zsh", "/bin/bash", "/bin/sh", "zsh", "bash", "sh"];
	const seen = new Set<string>();
	const candidates: ShellCandidate[] = [];
	for (const raw of list) {
		if (typeof raw !== "string") continue;
		const candidate = shellCandidate(raw);
		if (candidate === null) continue;
		const key = `${candidate.shell}\0${candidate.args.join(" ")}`;
		if (seen.has(key)) continue;
		seen.add(key);
		candidates.push(candidate);
	}
	return candidates;
}

/** Local PTYs in this process's container: the default backend when the integrator supplies none. */
export class LocalTerminalBackend implements TerminalBackend {
	readonly #baseEnv: NodeJS.ProcessEnv;

	constructor(baseEnv: NodeJS.ProcessEnv = process.env) {
		this.#baseEnv = baseEnv;
	}

	async checkCwd(cwd: string): Promise<TerminalCwdCheck> {
		try {
			const info = statSync(cwd);
			return info.isDirectory() ? { ok: true } : { ok: false, reason: "not-directory" };
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT" || code === "ENOTDIR") return { ok: false, reason: "not-found" };
			return { ok: false, reason: "stat", cause: error };
		}
	}

	async open(input: TerminalBackendInput): Promise<TerminalBackendProcess> {
		const env = spawnEnvironment(this.#baseEnv, { ...input.env }, input.threadId);
		let lastError: unknown;
		let started: { process: IPty } | undefined;
		const candidates = shellCandidates({ ...this.#baseEnv, ...env });
		for (const candidate of candidates) {
			if (candidate.shell.includes("/") && !existsSync(candidate.shell)) continue;
			try {
				const process = spawnPty(candidate.shell, candidate.args, {
					name: "xterm-256color",
					cwd: input.cwd,
					cols: input.cols,
					rows: input.rows,
					env,
				});
				started = { process };
				break;
			} catch (error) {
				lastError = error;
			}
		}
		if (started === undefined) {
			throw new Error(lastError instanceof Error ? lastError.message : `Could not start a shell in ${input.cwd}.`);
		}
		const process = started.process;
		process.onData((data) => input.onData(data));
		process.onExit(({ exitCode, signal }) =>
			input.onExit({
				exitCode: Number.isInteger(exitCode) ? exitCode : null,
				exitSignal: Number.isInteger(signal) ? (signal as number) : null,
			}),
		);
		return {
			pid: process.pid,
			write(data) {
				process.write(typeof data === "string" ? data : Buffer.from(data));
			},
			resize(cols, rows) {
				process.resize(cols, rows);
			},
			close() {
				try {
					process.kill();
				} catch {
					// already gone
				}
			},
		};
	}
}

export class TerminalSessions {
	readonly managerId = randomUUID();
	readonly #sessions = new Map<string, Session>();
	readonly #closed = new Set<string>();
	readonly #metadataListeners = new Set<MetadataListener>();
	readonly #historyDir: string;
	readonly #log: Logger;
	readonly #backend: TerminalBackend;
	#disposed = false;

	constructor(options: { readonly stateDir: string; readonly log: Logger; readonly env?: NodeJS.ProcessEnv; readonly backend?: TerminalBackend }) {
		this.#historyDir = join(options.stateDir, "terminal-history");
		mkdirSync(this.#historyDir, { recursive: true });
		this.#log = options.log;
		this.#backend = options.backend ?? new LocalTerminalBackend(options.env ?? process.env);
	}

	// ---- persistence -------------------------------------------------------------------------------------------

	#historyFile(threadId: string, terminalId: string): string {
		return join(this.#historyDir, `${hash(sessionKey(threadId, terminalId))}.json`);
	}

	#readPersisted(threadId: string, terminalId: string): string {
		try {
			const raw = JSON.parse(readFileSync(this.#historyFile(threadId, terminalId), "utf8")) as { threadId?: unknown; terminalId?: unknown; history?: unknown };
			if (raw.threadId === threadId && raw.terminalId === terminalId && typeof raw.history === "string") return raw.history;
		} catch {
			// missing or unreadable history is an empty terminal
		}
		return "";
	}

	#writePersisted(threadId: string, terminalId: string, history: string): void {
		try {
			const file = this.#historyFile(threadId, terminalId);
			const temp = `${file}.${process.pid}.tmp`;
			writeFileSync(temp, JSON.stringify({ threadId, terminalId, history }), { mode: 0o600 });
			renameSync(temp, file);
		} catch (error) {
			this.#log.warn("could not persist terminal history", { threadId, terminalId, error: String(error) });
		}
	}

	#deletePersisted(threadId: string, terminalId: string): void {
		try {
			unlinkSync(this.#historyFile(threadId, terminalId));
		} catch {
			// already absent
		}
	}

	#deletePersistedThread(threadId: string): void {
		let names: string[] = [];
		try {
			names = readdirSync(this.#historyDir);
		} catch {
			return;
		}
		for (const name of names) {
			if (!name.endsWith(".json")) continue;
			const file = join(this.#historyDir, name);
			try {
				const raw = JSON.parse(readFileSync(file, "utf8")) as { threadId?: unknown };
				if (raw.threadId === threadId) unlinkSync(file);
			} catch {
				// leave unreadable files alone
			}
		}
	}

	#persist(session: Session, immediate = false): void {
		if (immediate) {
			if (session.persistTimer !== undefined) clearTimeout(session.persistTimer);
			session.persistTimer = undefined;
			this.#writePersisted(session.threadId, session.terminalId, trimHistory(session.history));
			return;
		}
		if (session.persistTimer !== undefined) return;
		session.persistTimer = setTimeout(() => {
			session.persistTimer = undefined;
			this.#writePersisted(session.threadId, session.terminalId, trimHistory(session.history));
		}, PERSIST_DEBOUNCE_MS);
		session.persistTimer.unref?.();
	}

	// ---- session helpers ---------------------------------------------------------------------------------------

	#snapshot(session: Session, options: Pick<TerminalObserveInput, "maxHistoryBytes" | "supportsSnapshotSequenceState"> = {}): TerminalSessionSnapshot {
		let history = session.history;
		let historySequenceState: number | undefined;
		if (options.maxHistoryBytes !== undefined) {
			const retained = retainTerminalSnapshotHistory(history, options.maxHistoryBytes);
			history = retained.history;
			if (options.supportsSnapshotSequenceState === true && "historySequenceState" in retained) historySequenceState = retained.historySequenceState;
		}
		return {
			threadId: session.threadId,
			terminalId: session.terminalId,
			cwd: session.cwd,
			worktreePath: session.worktreePath,
			status: session.status,
			pid: session.pid,
			supportsConditionalWrites: true,
			history,
			...(historySequenceState === undefined ? {} : { historySequenceState }),
			exitCode: session.exitCode,
			exitSignal: session.exitSignal,
			label: getTerminalLabel(session.terminalId).slice(0, 128),
			updatedAt: session.updatedAt,
			sequence: session.eventSequence,
			sessionGeneration: session.sessionGeneration,
			cols: session.cols,
			rows: session.rows,
			...(session.error === undefined ? {} : { error: session.error }),
		};
	}

	#summary(session: Session): TerminalSummary {
		return {
			threadId: session.threadId,
			terminalId: session.terminalId,
			cwd: session.cwd,
			worktreePath: session.worktreePath,
			status: session.status,
			pid: session.pid,
			exitCode: session.exitCode,
			exitSignal: session.exitSignal,
			hasRunningSubprocess: false,
			label: getTerminalLabel(session.terminalId).slice(0, 128),
			updatedAt: session.updatedAt,
		};
	}

	#bump(session: Session): number {
		session.eventSequence += 1;
		session.updatedAt = isoNow();
		return session.eventSequence;
	}

	#emit(session: Session, event: TerminalAttachStreamEvent): void {
		for (const listener of [...session.listeners]) {
			try {
				listener(event);
			} catch (error) {
				this.#log.warn("terminal listener failed", { error: String(error) });
			}
		}
	}

	#emitMetadata(event: TerminalMetadataStreamEvent): void {
		for (const listener of [...this.#metadataListeners]) {
			try {
				listener(event);
			} catch (error) {
				this.#log.warn("terminal metadata listener failed", { error: String(error) });
			}
		}
	}

	#metadataChanged(session: Session): void {
		this.#emitMetadata({ type: "upsert", terminal: this.#summary(session) });
	}

	#baseEvent(session: Session, sequence: number) {
		return { threadId: session.threadId, terminalId: session.terminalId, sequence };
	}

	#stopProcess(session: Session): void {
		session.generation += 1;
		const process = session.process;
		session.process = null;
		if (process === null) return;
		try {
			process.close();
		} catch {
			// already gone
		}
	}

	async #validateCwd(cwd: string): Promise<void> {
		let check: TerminalCwdCheck;
		try {
			check = await this.#backend.checkCwd(cwd);
		} catch (error) {
			check = { ok: false, reason: "stat", cause: error };
		}
		if (check.ok) return;
		if (check.reason === "not-found") throw new TerminalCwdNotFoundErrorClass({ cwd });
		if (check.reason === "not-directory") throw new TerminalCwdNotDirectoryErrorClass({ cwd });
		throw new TerminalCwdStatErrorClass({ cwd, cause: check.cause });
	}

	async #startSession(session: Session, kind: "started" | "restarted"): Promise<void> {
		this.#stopProcess(session);
		const generation = session.generation;
		session.status = "starting";
		session.error = undefined;
		session.pid = null;
		session.exitCode = null;
		session.exitSignal = null;
		session.updatedAt = isoNow();
		this.#metadataChanged(session);

		let ended = false;
		let process: TerminalBackendProcess;
		try {
			process = await this.#backend.open({
				threadId: session.threadId,
				terminalId: session.terminalId,
				cwd: session.cwd,
				cols: session.cols,
				rows: session.rows,
				env: session.runtimeEnv,
				onData: (data) => {
					if (session.generation !== generation || this.#disposed) return;
					session.history = trimHistory(`${session.history}${data}`);
					const sequence = this.#bump(session);
					this.#emit(session, { type: "output", ...this.#baseEvent(session, sequence), data });
					this.#persist(session);
				},
				onExit: (exit) => {
					if (session.generation !== generation || this.#disposed) return;
					ended = true;
					session.process = null;
					session.pid = null;
					if (exit.error !== undefined) {
						session.status = "error";
						session.error = exit.error;
						session.exitCode = null;
						session.exitSignal = null;
						const sequence = this.#bump(session);
						this.#emit(session, { type: "error", ...this.#baseEvent(session, sequence), message: exit.error });
					} else {
						session.status = "exited";
						session.error = undefined;
						session.exitCode = exit.exitCode;
						session.exitSignal = exit.exitSignal;
						const sequence = this.#bump(session);
						this.#emit(session, { type: "exited", ...this.#baseEvent(session, sequence), exitCode: exit.exitCode, exitSignal: exit.exitSignal });
					}
					this.#metadataChanged(session);
					this.#persist(session, true);
				},
			});
		} catch (error) {
			if (session.generation !== generation || this.#disposed) return;
			const message = error instanceof Error ? error.message : `Could not start a shell in ${session.cwd}.`;
			session.status = "error";
			session.error = message;
			session.pid = null;
			const sequence = this.#bump(session);
			this.#emit(session, { type: "error", ...this.#baseEvent(session, sequence), message });
			this.#metadataChanged(session);
			return;
		}

		if (session.generation !== generation || this.#disposed) {
			try {
				process.close();
			} catch {
				// gone with the session
			}
			return;
		}
		if (ended) {
			try {
				process.close();
			} catch {
				// already exited
			}
			return;
		}
		session.process = process;
		session.pid = process.pid;
		session.status = "running";
		const sequence = this.#bump(session);
		const snapshot = this.#snapshot(session);
		if (kind === "restarted") this.#emit(session, { type: "restarted", ...this.#baseEvent(session, sequence), snapshot });
		else this.#emit(session, { type: "snapshot", snapshot });
		this.#metadataChanged(session);
	}

	#createSession(input: TerminalOpenInput): Session {
		const key = sessionKey(input.threadId, input.terminalId);
		const inherited = trimHistory(this.#readPersisted(input.threadId, input.terminalId));
		const session: Session = {
			key,
			threadId: input.threadId,
			terminalId: input.terminalId,
			cwd: input.cwd,
			worktreePath: input.worktreePath ?? null,
			status: "starting",
			pid: null,
			process: null,
			history: inherited,
			eventSequence: 0,
			sessionGeneration: randomUUID(),
			cols: input.cols ?? DEFAULT_COLS,
			rows: input.rows ?? DEFAULT_ROWS,
			exitCode: null,
			exitSignal: null,
			updatedAt: isoNow(),
			error: undefined,
			stopOnSettle: input.stopOnSettle ?? false,
			runtimeEnv: { ...(input.env ?? {}) },
			listeners: new Set(),
			persistTimer: undefined,
			generation: 0,
		};
		this.#sessions.set(key, session);
		this.#closed.delete(key);
		return session;
	}

	async open(input: TerminalOpenInput): Promise<TerminalSessionSnapshot> {
		if (this.#disposed) throw new Error("terminal manager is closed");
		await this.#validateCwd(input.cwd);
		const key = sessionKey(input.threadId, input.terminalId);
		const existing = this.#sessions.get(key);
		if (existing === undefined) {
			const session = this.#createSession(input);
			await this.#startSession(session, "started");
			return this.#snapshot(session);
		}
		const session = existing;
		if (input.stopOnSettle !== undefined) session.stopOnSettle = input.stopOnSettle;
		const nextEnv: Record<string, string> = { ...(input.env ?? {}) };
		const sameEnv = JSON.stringify(Object.entries(session.runtimeEnv).sort()) === JSON.stringify(Object.entries(nextEnv).sort());
		const nextWorktree = input.worktreePath !== undefined ? (input.worktreePath ?? null) : session.worktreePath;
		const changed = session.cwd !== input.cwd || session.worktreePath !== nextWorktree || !sameEnv;
		const targetCols = input.cols ?? session.cols;
		const targetRows = input.rows ?? session.rows;
		if (changed || session.status === "exited" || session.status === "error") {
			this.#stopProcess(session);
			session.cwd = input.cwd;
			session.worktreePath = nextWorktree;
			session.runtimeEnv = nextEnv;
			session.history = "";
			session.sessionGeneration = randomUUID();
			session.cols = targetCols;
			session.rows = targetRows;
			this.#persist(session, true);
			await this.#startSession(session, "started");
		} else {
			if (session.process !== null && session.status === "running" && (session.cols !== targetCols || session.rows !== targetRows)) {
				this.#resizeSession(session, targetCols, targetRows);
			}
		}
		return this.#snapshot(session);
	}

	async attach(input: TerminalAttachInput, emit: Listener): Promise<() => void> {
		if (this.#disposed) throw new Error("terminal manager is closed");
		const key = sessionKey(input.threadId, input.terminalId);
		const existing = this.#sessions.get(key);
		let session: Session | undefined;
		if (existing === undefined) {
			if (input.resume === true && this.#closed.has(key)) {
				emit({ type: "closed", threadId: input.threadId, terminalId: input.terminalId });
				return () => {};
			}
			if (input.cwd === undefined) throw new TerminalSessionLookupError({ threadId: input.threadId, terminalId: input.terminalId });
			await this.#validateCwd(input.cwd);
			session = this.#createSession({
				threadId: input.threadId,
				terminalId: input.terminalId,
				cwd: input.cwd,
				...(input.worktreePath === undefined ? {} : { worktreePath: input.worktreePath }),
				...(input.cols === undefined ? {} : { cols: input.cols }),
				...(input.rows === undefined ? {} : { rows: input.rows }),
				...(input.env === undefined ? {} : { env: input.env }),
				...(input.stopOnSettle === undefined ? {} : { stopOnSettle: input.stopOnSettle }),
			});
			session.listeners.add(emit);
			await this.#startSession(session, "started");
			return () => session?.listeners.delete(emit);
		}
		session = existing;
		const targetCols = input.cols ?? session.cols;
		const targetRows = input.rows ?? session.rows;
		if (input.resume !== true && session.process === null && input.cwd !== undefined && input.restartIfNotRunning === true) {
			await this.#validateCwd(input.cwd);
			session.cwd = input.cwd;
			session.worktreePath = input.worktreePath !== undefined ? (input.worktreePath ?? null) : session.worktreePath;
			session.runtimeEnv = { ...(input.env ?? {}) };
			session.cols = targetCols;
			session.rows = targetRows;
			session.listeners.add(emit);
			await this.#startSession(session, "started");
			return () => session?.listeners.delete(emit);
		}
		if (input.resume !== true && input.stopOnSettle !== undefined) session.stopOnSettle = input.stopOnSettle;
		if (input.resume !== true) {
			if (input.cwd !== undefined && input.cwd !== session.cwd) {
				await this.#validateCwd(input.cwd);
				session.cwd = input.cwd;
				session.worktreePath = input.worktreePath !== undefined ? (input.worktreePath ?? null) : session.worktreePath;
				session.runtimeEnv = { ...(input.env ?? {}) };
				session.history = "";
				session.sessionGeneration = randomUUID();
				this.#persist(session, true);
				session.listeners.add(emit);
				await this.#startSession(session, "started");
				return () => session?.listeners.delete(emit);
			}
			if (input.env !== undefined) {
				const next = { ...input.env };
				const same = JSON.stringify(Object.entries(session.runtimeEnv).sort()) === JSON.stringify(Object.entries(next).sort());
				if (!same) {
					session.runtimeEnv = next;
					session.history = "";
					session.sessionGeneration = randomUUID();
					this.#persist(session, true);
					session.listeners.add(emit);
					await this.#startSession(session, "started");
					return () => session?.listeners.delete(emit);
				}
			}
		}
		if (session.process !== null && session.status === "running" && (session.cols !== targetCols || session.rows !== targetRows)) {
			this.#resizeSession(session, targetCols, targetRows);
		}
		session.listeners.add(emit);
		emit({ type: "snapshot", snapshot: this.#snapshot(session, input) });
		return () => session?.listeners.delete(emit);
	}

	async observe(input: TerminalObserveInput, emit: Listener): Promise<() => void> {
		const session = this.#sessions.get(sessionKey(input.threadId, input.terminalId));
		if (session === undefined) throw new TerminalSessionLookupError({ threadId: input.threadId, terminalId: input.terminalId });
		session.listeners.add(emit);
		emit({ type: "snapshot", snapshot: this.#snapshot(session, input) });
		return () => session.listeners.delete(emit);
	}

	async write(input: TerminalWriteInput): Promise<void> {
		const session = this.#sessions.get(sessionKey(input.threadId, input.terminalId));
		if (session === undefined) {
			if (input.expectedPid !== undefined) throw new TerminalProcessChangedError();
			throw new TerminalSessionLookupError({ threadId: input.threadId, terminalId: input.terminalId });
		}
		if (input.expectedPid !== undefined && (session.pid !== input.expectedPid || session.status !== "running")) {
			throw new TerminalProcessChangedError();
		}
		if (session.status === "exited") return;
		const process = session.process;
		if (process === null || session.status !== "running" || session.pid === null) {
			throw new TerminalNotRunningError({ threadId: input.threadId, terminalId: input.terminalId });
		}
		if (input.plainWrite === "abort" && input.data.length === 0) return;
		try {
			const data = input.binary === true ? Buffer.from(input.data, "latin1") : input.data;
			process.write(data);
		} catch (error) {
			throw new TerminalWriteError({ threadId: input.threadId, terminalId: input.terminalId, terminalPid: session.pid, cause: error });
		}
	}

	#resizeSession(session: Session, cols: number, rows: number): void {
		const process = session.process;
		if (process === null || session.status !== "running" || session.pid === null) return;
		try {
			process.resize(cols, rows);
		} catch (error) {
			throw new TerminalResizeError({ threadId: session.threadId, terminalId: session.terminalId, terminalPid: session.pid, cols, rows, cause: error });
		}
		session.cols = cols;
		session.rows = rows;
		const sequence = this.#bump(session);
		this.#emit(session, {
			type: "activity",
			...this.#baseEvent(session, sequence),
			hasRunningSubprocess: false,
			label: getTerminalLabel(session.terminalId).slice(0, 128),
			cols,
			rows,
		});
		this.#metadataChanged(session);
	}

	async resize(input: TerminalResizeInput): Promise<void> {
		const session = this.#sessions.get(sessionKey(input.threadId, input.terminalId));
		if (session === undefined || session.status !== "running" || session.process === null) return;
		if (session.cols === input.cols && session.rows === input.rows) return;
		this.#resizeSession(session, input.cols, input.rows);
	}

	async clear(input: TerminalClearInput): Promise<void> {
		const session = this.#sessions.get(sessionKey(input.threadId, input.terminalId));
		if (session === undefined) throw new TerminalSessionLookupError({ threadId: input.threadId, terminalId: input.terminalId });
		session.history = "";
		session.sessionGeneration = randomUUID();
		this.#persist(session, true);
		const sequence = this.#bump(session);
		this.#emit(session, { type: "cleared", ...this.#baseEvent(session, sequence) });
		this.#metadataChanged(session);
	}

	async close(input: TerminalCloseInput): Promise<void> {
		if (input.terminalId !== undefined) {
			this.#closeSession(input.threadId, input.terminalId, input.deleteHistory === true);
			return;
		}
		for (const session of [...this.#sessions.values()]) {
			if (session.threadId === input.threadId) this.#closeSession(input.threadId, session.terminalId, false);
		}
		if (input.deleteHistory === true) this.#deletePersistedThread(input.threadId);
	}

	#closeSession(threadId: string, terminalId: string, deleteHistory: boolean): void {
		const key = sessionKey(threadId, terminalId);
		const session = this.#sessions.get(key);
		if (session !== undefined) {
			this.#stopProcess(session);
			session.status = "exited";
			session.pid = null;
			if (deleteHistory) {
				session.history = "";
				this.#deletePersisted(threadId, terminalId);
				if (session.persistTimer !== undefined) clearTimeout(session.persistTimer);
				session.persistTimer = undefined;
			} else {
				this.#persist(session, true);
			}
			const sequence = this.#bump(session);
			this.#emit(session, { type: "closed", ...this.#baseEvent(session, sequence) });
			this.#sessions.delete(key);
		}
		this.#closed.add(key);
		this.#emitMetadata({ type: "remove", threadId, terminalId });
	}

	async closeOnSettle(threadId: string): Promise<void> {
		for (const session of [...this.#sessions.values()]) {
			if (session.threadId === threadId && session.stopOnSettle) this.#closeSession(threadId, session.terminalId, false);
		}
	}

	subscribeMetadata(listener: MetadataListener): () => void {
		this.#metadataListeners.add(listener);
		const terminals = [...this.#sessions.values()].map((session) => this.#summary(session)).sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.threadId.localeCompare(right.threadId) || left.terminalId.localeCompare(right.terminalId));
		listener({ type: "snapshot", terminals, managerId: this.managerId });
		return () => {
			this.#metadataListeners.delete(listener);
		};
	}

	async dispose(): Promise<void> {
		this.#disposed = true;
		for (const session of this.#sessions.values()) {
			if (session.persistTimer !== undefined) clearTimeout(session.persistTimer);
			session.persistTimer = undefined;
			this.#writePersisted(session.threadId, session.terminalId, trimHistory(session.history));
			this.#stopProcess(session);
			session.listeners.clear();
		}
		this.#sessions.clear();
		this.#metadataListeners.clear();
	}
}
