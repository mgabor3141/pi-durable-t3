// The public contract between the T3 bridge and whoever runs T3's integrated terminal shells. Kept free of T3's
// vendored contracts so an integrator (claw) can implement a backend in its own container without importing them.

/** How a backend checks that a terminal's folder exists: local filesystem, or the execution container. */
export type TerminalCwdCheck =
	| { readonly ok: true }
	| { readonly ok: false; readonly reason: "not-found" | "not-directory" | "stat"; readonly cause?: unknown };

/** What an exit reports: an exit code/signal, or a backend error (for example a lost SSH connection). */
export interface TerminalBackendExit {
	readonly exitCode: number | null;
	readonly exitSignal: number | null;
	readonly error?: string;
}

/** A program running in a pseudo-terminal somewhere (this process, or the workspace container over pi-env). */
export interface TerminalBackendProcess {
	readonly pid: number;
	write(data: string | Uint8Array): void;
	resize(cols: number, rows: number): void;
	close(): void;
}

export interface TerminalBackendInput {
	readonly threadId: string;
	readonly terminalId: string;
	readonly cwd: string;
	readonly cols: number;
	readonly rows: number;
	readonly env: Readonly<Record<string, string>>;
	readonly onData: (data: string) => void;
	readonly onExit: (exit: TerminalBackendExit) => void;
}

/**
 * Where T3's integrated terminal shells run. The bridge's default spawns local `node-pty` processes in its own
 * container; an integrator whose agent works in another container supplies one that runs there instead (claw's
 * `workspaceTerminalBackend` uses pi-env's daemon PTY over SSH).
 */
export interface TerminalBackend {
	checkCwd(cwd: string): Promise<TerminalCwdCheck>;
	open(input: TerminalBackendInput): Promise<TerminalBackendProcess>;
}
