// T3's integrated terminals (`terminal.*`): a real shell on this host, its snapshot and live output, write/resize/clear/
// close, metadata, and retained history across close/reopen.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import type { TerminalAttachStreamEvent, TerminalMetadataStreamEvent } from "@t3tools/contracts/terminal";
import { TerminalProcessChangedError, TerminalSessionLookupError } from "@t3tools/contracts/terminal";
import { TerminalSessions } from "../src/t3/terminal.ts";
import { quietLog } from "./threads-harness.ts";
import { until } from "./wait.ts";

it("opens a PTY, streams its output, writes, resizes, clears, closes and keeps history", { timeout: 30_000 }, async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-durable-t3-terminal-"));
	const manager = new TerminalSessions({ stateDir: dir, log: quietLog });
	onTestFinished(async () => {
		await manager.dispose();
		await rm(dir, { recursive: true, force: true });
	});
	const threadId = "thread-1";
	const terminalId = "term-1";
	await expect(manager.open({ threadId, terminalId: "missing", cwd: join(dir, "no-such-folder") })).rejects.toMatchObject({ _tag: "TerminalCwdNotFoundError" });

	const events: TerminalAttachStreamEvent[] = [];
	const metadata: TerminalMetadataStreamEvent[] = [];
	const stopMetadata = manager.subscribeMetadata((event) => metadata.push(event));
	const stopAttach = await manager.attach({ threadId, terminalId, cwd: dir, cols: 80, rows: 24 }, (event) => events.push(event));
	const snapshot = events[0];
	expect(snapshot).toMatchObject({ type: "snapshot", snapshot: { threadId, terminalId, cwd: dir, worktreePath: null, status: "running", cols: 80, rows: 24, supportsConditionalWrites: true } });
	const pid = snapshot?.type === "snapshot" ? snapshot.snapshot.pid : null;
	expect(pid).toBeGreaterThan(0);
	await until("terminal metadata", () => metadata.some((event) => event.type === "upsert" && event.terminal.terminalId === terminalId && event.terminal.status === "running"));

	await manager.write({ threadId, terminalId, data: "printf 'terminal-%s\\n' ok\n", expectedPid: pid! });
	await until("the terminal answered", () => events.some((event) => event.type === "output" && event.data.includes("terminal-ok")));
	await expect(manager.write({ threadId, terminalId, data: "x", expectedPid: pid! + 1 })).rejects.toBeInstanceOf(TerminalProcessChangedError);

	await manager.resize({ threadId, terminalId, cols: 90, rows: 30 });
	await until("the resize activity", () => events.some((event) => event.type === "activity" && event.cols === 90 && event.rows === 30));

	const observed: TerminalAttachStreamEvent[] = [];
	const stopObserve = await manager.observe({ threadId, terminalId, maxHistoryBytes: 64 * 1024 }, (event) => observed.push(event));
	expect(observed[0]).toMatchObject({ type: "snapshot", snapshot: { status: "running", cols: 90, rows: 30 } });
	expect(observed[0]?.type === "snapshot" ? observed[0].snapshot.history : "").toContain("terminal-ok");
	stopObserve();

	await manager.clear({ threadId, terminalId });
	await until("the clear event", () => events.some((event) => event.type === "cleared"));
	expect(metadata.some((event) => event.type === "upsert" && event.terminal.terminalId === terminalId)).toBe(true);

	await manager.close({ threadId, terminalId });
	await until("the closed event", () => events.some((event) => event.type === "closed"));
	expect(metadata.at(-1)).toMatchObject({ type: "remove", threadId, terminalId });
	stopAttach();
	stopMetadata();
	await expect(manager.observe({ threadId, terminalId }, () => {})).rejects.toBeInstanceOf(TerminalSessionLookupError);

	// Reopen inherits the retained (cleared here) history; a fresh output persists after close.
	const reopenedEvents: TerminalAttachStreamEvent[] = [];
	const stopReopened = await manager.attach({ threadId, terminalId, cwd: dir }, (event) => reopenedEvents.push(event));
	expect(reopenedEvents[0]).toMatchObject({ type: "snapshot", snapshot: { status: "running", history: "" } });
	await manager.write({ threadId, terminalId, data: "printf 'kept-%s\\n' yes\n" });
	await until("the reopened answer", () => reopenedEvents.some((event) => event.type === "output" && event.data.includes("kept-yes")));
	await manager.close({ threadId, terminalId });
	stopReopened();

	// An attach that resumes a closed terminal reads as closed, never recreating it.
	const resumed: TerminalAttachStreamEvent[] = [];
	const stopResume = await manager.attach({ threadId, terminalId, resume: true }, (event) => resumed.push(event));
	expect(resumed[0]).toMatchObject({ type: "closed", threadId, terminalId });
	stopResume();

	const historyEvents: TerminalAttachStreamEvent[] = [];
	const stopHistory = await manager.attach({ threadId, terminalId, cwd: dir }, (event) => historyEvents.push(event));
	expect(historyEvents[0]?.type === "snapshot" ? historyEvents[0].snapshot.history : "").toContain("kept-yes");
	stopHistory();
	await manager.close({ threadId, terminalId, deleteHistory: true });

	const deletedEvents: TerminalAttachStreamEvent[] = [];
	const stopDeleted = await manager.attach({ threadId, terminalId, cwd: dir }, (event) => deletedEvents.push(event));
	expect(deletedEvents[0]?.type === "snapshot" ? deletedEvents[0].snapshot.history : "").toBe("");
	stopDeleted();
	await manager.close({ threadId, terminalId, deleteHistory: true });
});
