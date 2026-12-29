// T3's shell stream cursor and wire options: resume at head, replay of kept changes, sparse `thread.patched`
// updates with `acceptShellDeltas`, HTTP `resumable`, `snapshot-required`, omissions and `getThreadFamily`.
import { expect, it, onTestFinished, vi } from "vitest";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { OrchestrationV2ShellHttpSnapshot, OrchestrationV2ShellStreamItem, OrchestrationV2ThreadFamily } from "@t3tools/contracts";
import type { OrchestrationV2ShellSnapshot, OrchestrationV2ThreadShell } from "@t3tools/contracts";
import { attachT3, mintPairingCode } from "../src/bridge.ts";
import { diffThreadShell, ShellWireTransform, trimShellSnapshot } from "../src/t3/shell-stream.ts";
import { makeThreads } from "./threads-harness.ts";
import { connectWs, exitValue, pair, waitListening, type Frame } from "./ws-rpc.ts";
import { until } from "./wait.ts";

type Any = any;
const items = (ws: { chunks(id: number): Frame[] }, id: number): Any[] => ws.chunks(id).flatMap((frame) => (frame.values ?? []) as Any[]);

const shell = (id: string, lineage: Any, status: Any = "completed"): OrchestrationV2ThreadShell =>
	({
		id,
		lineage,
		status,
		activityRunStatus: null,
		pendingRuntimeRequest: null,
		pendingBackgroundTasks: [],
		lifecycle: "ready",
		updatedAt: DateTime.makeUnsafe(1_000),
	} as unknown as OrchestrationV2ThreadShell);

it("differs shells into patches, keeps compact markers, and suppresses updatedAt-only rows", () => {
	const root = shell("root", { relationshipToParent: "fork", parentThreadId: null, rootThreadId: "root", sideChat: false, workflowStep: false });
	const before = { ...root, lastVisitedAt: null, opens: null } as OrchestrationV2ThreadShell;
	const snapshot: OrchestrationV2ShellSnapshot = { schemaVersion: 1, snapshotSequence: 1, projects: [], threads: [before], archivedThreads: [] };
	vi.spyOn(Date, "now").mockReturnValue(10_000);
	onTestFinished(() => { vi.restoreAllMocks(); });
	const transform = new ShellWireTransform({ acceptShellDeltas: true, compactShell: true, compactIds: true });
	expect(transform.snapshot(snapshot)).toMatchObject({ kind: "snapshot", compactShell: true, idTable: true });
	const visited = { ...before, lastVisitedAt: DateTime.makeUnsafe(2_000), opens: { openedAt: 2_000, score: 1, picks: [] } } as OrchestrationV2ThreadShell;
	const patched = transform.item({ kind: "thread.updated", sequence: 2, location: "active", thread: visited });
	expect(patched).toMatchObject({ kind: "thread.patched", threadId: "root", patch: { lastVisitedAt: DateTime.makeUnsafe(2_000) } });
	expect(Object.keys((patched as Any).patch)).not.toContain("title");
	expect(diffThreadShell(before, visited)).toMatchObject({ lastVisitedAt: DateTime.makeUnsafe(2_000) });
	// An updatedAt-only update within five seconds is dropped; an update that removes a field is a full row.
	const updatedAtOnly = { ...visited, updatedAt: DateTime.makeUnsafe(3_000) } as OrchestrationV2ThreadShell;
	expect(transform.item({ kind: "thread.updated", sequence: 3, location: "active", thread: updatedAtOnly })).toBeUndefined();
	expect(diffThreadShell(visited, updatedAtOnly)).toEqual({ updatedAt: DateTime.makeUnsafe(3_000) });
	const removedField = { ...visited } as OrchestrationV2ThreadShell;
	delete (removedField as Any).opens;
	expect(diffThreadShell(visited, removedField)).toBeNull();
	expect(transform.item({ kind: "thread.updated", sequence: 4, location: "active", thread: removedField })).toMatchObject({ kind: "thread.updated", compactShell: true });
});

it("omits idle subagent shells but keeps their live chains", () => {
	const listed = shell("root", { relationshipToParent: "fork", parentThreadId: null, rootThreadId: "root", sideChat: false, workflowStep: false });
	const parent = shell("parent", { relationshipToParent: "subagent", parentThreadId: "root", rootThreadId: "root", sideChat: false, workflowStep: false }, "completed");
	const child = shell("child", { relationshipToParent: "subagent", parentThreadId: "parent", rootThreadId: "root", sideChat: false, workflowStep: false }, "running");
	const idle = shell("idle", { relationshipToParent: "subagent", parentThreadId: "root", rootThreadId: "root", sideChat: false, workflowStep: false }, "completed");
	const snapshot: OrchestrationV2ShellSnapshot = { schemaVersion: 1, snapshotSequence: 1, projects: [], threads: [listed, parent, child, idle], archivedThreads: [] };
	expect(trimShellSnapshot(snapshot, true).threads.map((thread) => thread.id)).toEqual(["root", "parent", "child"]);
	expect(trimShellSnapshot(snapshot, false).threads).toHaveLength(4);
});

it("resumes the shell by cursor, replays changes, patches live rows, answers HTTP resume and serves families", async () => {
	const port = 5180;
	const f = await makeThreads({ projects: [{ id: "p-alpha" }] });
	const stateDir = joinState(f.root);
	const t3 = await attachT3(f.harness, { models: f.model.models, stateDir, env: new NodeExecutionEnv({ cwd: f.root }), listen: { host: "127.0.0.1", port } });
	const sockets: Array<{ close(): void }> = [];
	onTestFinished(async () => {
		for (const socket of sockets) socket.close();
		await t3.close();
	});
	expect(await waitListening(port)).toBe(true);
	const token = await pair(port, mintPairingCode(stateDir).code);
	const wsA = await connectWs(port, token);
	sockets.push(wsA);
	const shellA = await wsA.open("orchestration.subscribeShell", { requestCompletionMarker: true });
	await until("the initial shell snapshot", () => items(wsA, shellA).some((item) => item.kind === "snapshot"));
	const snapshot = items(wsA, shellA).find((item) => item.kind === "snapshot").snapshot as Any;
	expect(snapshot.eventLogId).toBeTypeOf("string");
	expect(items(wsA, shellA).find((item) => item.kind === "synchronized")).toMatchObject({ throughSequence: snapshot.snapshotSequence, eventLogId: snapshot.eventLogId });

	// A cursor at the head resumes without a snapshot.
	const wsB = await connectWs(port, token);
	sockets.push(wsB);
	const shellB = await wsB.open("orchestration.subscribeShell", {
		afterSequence: snapshot.snapshotSequence,
		eventLogId: snapshot.eventLogId,
		requestCompletionMarker: true,
		acceptShellDeltas: true,
	});
	await until("head resume synchronized", () => items(wsB, shellB).some((item) => item.kind === "synchronized"));
	expect(items(wsB, shellB).some((item) => item.kind === "snapshot")).toBe(false);
	expect(items(wsB, shellB).find((item) => item.kind === "synchronized")).toMatchObject({ throughSequence: snapshot.snapshotSequence });

	const providers = exitValue(await wsA.call("server.refreshProviders", {}), "server.refreshProviders") as { providers: { instanceId: string; models: { slug: string }[] }[] };
	const provider = providers.providers.find((entry) => entry.models.length > 0)!;
	const threadId = "shell-resume-thread";
	exitValue(
		await wsA.call("orchestration.dispatchCommand", {
			type: "thread.create",
			commandId: "shell-create",
			threadId,
			projectId: "p-alpha",
			title: "Resumed",
			modelSelection: { instanceId: provider.instanceId, model: provider.models[0]!.slug },
			runtimeMode: "full-access",
			interactionMode: "default",
			branch: null,
			worktreePath: null,
			createdBy: "user",
			creationSource: "web",
		}),
		"thread.create",
	);
	await until("the live shell row", () => items(wsB, shellB).some((item) => item.kind === "thread.updated" && item.thread?.id === threadId));
	await until("the original subscriber's live row", () => items(wsA, shellA).some((item) => item.kind === "thread.updated" && item.thread?.id === threadId));

	const visitedAt = new Date().toISOString();
	exitValue(await wsA.call("orchestration.dispatchCommand", { type: "thread.visit", commandId: "shell-visit", threadId, visitedAt, opened: true }), "thread.visit");
	await until("the sparse visit patch", () => items(wsB, shellB).some((item) => item.kind === "thread.patched" && item.threadId === threadId && item.patch?.lastVisitedAt === visitedAt));
	const patch = items(wsB, shellB).find((item) => item.kind === "thread.patched" && item.threadId === threadId && item.patch?.lastVisitedAt === visitedAt);
	expect(patch.patch.lastVisitedAt).toBe(visitedAt);
	expect(Object.keys(patch.patch)).not.toContain("title");
	await until("the original subscriber's visit row", () => items(wsA, shellA).some((item) => item.kind === "thread.updated" && item.thread?.id === threadId && item.thread?.lastVisitedAt === visitedAt));

	// A cursor behind the head replays the kept changes rather than sending a snapshot.
	const wsC = await connectWs(port, token);
	sockets.push(wsC);
	const shellC = await wsC.open("orchestration.subscribeShell", {
		afterSequence: snapshot.snapshotSequence,
		eventLogId: snapshot.eventLogId,
		requestCompletionMarker: true,
	});
	await until("replay synchronized", () => items(wsC, shellC).some((item) => item.kind === "synchronized"));
	const replay = items(wsC, shellC);
	expect(replay.some((item) => item.kind === "snapshot")).toBe(false);
	expect(replay.some((item) => item.kind === "thread.updated" && item.thread?.id === threadId)).toBe(true);
	const synced = replay.find((item) => item.kind === "synchronized");
	expect(synced.throughSequence).toBeGreaterThan(snapshot.snapshotSequence);
	expect(replay.find((item) => item.kind === "thread.updated" && item.thread?.id === threadId)?.sequence).toBeGreaterThan(snapshot.snapshotSequence);

	// HTTP answers `resumable` for the same cursor and a snapshot for a stale event log id.
	const headers = { authorization: `Bearer ${token}`, "x-t3-orchestration-protocol": "2" };
	const resume = await fetch(`http://127.0.0.1:${port}/api/orchestration/shell?resumeFrom=${snapshot.snapshotSequence}&eventLogId=${encodeURIComponent(snapshot.eventLogId)}`, { headers });
	expect(resume.status).toBe(200);
	expect(await resume.json()).toEqual({ resumable: true });
	const stale = await fetch(`http://127.0.0.1:${port}/api/orchestration/shell?resumeFrom=${snapshot.snapshotSequence}&eventLogId=another-run`, { headers });
	expect(stale.status).toBe(200);
	const staleBody = (await stale.json()) as Any;
	expect(staleBody.resumable).toBeUndefined();
	expect(staleBody.eventLogId).toBeTypeOf("string");
	expect(staleBody.projectIdentities).toBeTypeOf("string");
	const compactRes = await fetch(`http://127.0.0.1:${port}/api/orchestration/shell?compactShell=1&compactIds=1&omitIdleSubagents=1`, { headers });
	expect(compactRes.status).toBe(200);
	const compactBody = Schema.decodeUnknownSync(OrchestrationV2ShellHttpSnapshot as Any)(await compactRes.json()) as Any;
	expect(compactBody.threads.some((thread: Any) => thread.id === threadId)).toBe(true);

	// A cursor that cannot be replayed with `httpSnapshotFallback` gets only `snapshot-required`.
	const wsD = await connectWs(port, token);
	sockets.push(wsD);
	const shellD = await wsD.open("orchestration.subscribeShell", {
		afterSequence: snapshot.snapshotSequence,
		eventLogId: "another-run",
		httpSnapshotFallback: true,
		requestCompletionMarker: true,
	});
	await until("snapshot-required", () => items(wsD, shellD).length > 0);
	expect(items(wsD, shellD).map((item) => item.kind)).toEqual(["snapshot-required"]);

	// Mobile's opted-in subscribe (compactShell, compactIds, acceptShellDeltas, omitIdleSubagents) decodes cleanly.
	const wsE = await connectWs(port, token);
	sockets.push(wsE);
	const shellE = await wsE.open("orchestration.subscribeShell", {
		requestCompletionMarker: true,
		omitIdleSubagents: true,
		compactShell: true,
		compactIds: true,
		acceptShellDeltas: true,
	});
	await until("mobile shell synchronized", () => items(wsE, shellE).some((item) => item.kind === "synchronized"));
	const decodedE = items(wsE, shellE).map((item) => Schema.decodeUnknownSync(OrchestrationV2ShellStreamItem as Any)(item) as Any);
	expect(decodedE[0]).toMatchObject({ kind: "snapshot" });
	expect(decodedE[0].snapshot.threads.some((thread: Any) => thread.id === threadId)).toBe(true);
	expect(decodedE.some((item: Any) => item.kind === "synchronized")).toBe(true);

	// The thread family serves active threads sharing the root.
	const familyEncoded = exitValue(await wsA.call("orchestration.getThreadFamily", { threadId, compactShell: true, compactIds: true }), "getThreadFamily");
	const family = Schema.decodeUnknownSync(OrchestrationV2ThreadFamily as Any)(familyEncoded) as { snapshotSequence: number; threads: Any[] };
	expect(Array.isArray(family.threads)).toBe(true);
	expect(family.threads.some((thread) => thread.id === threadId)).toBe(true);
	expect(exitValue(await wsA.call("orchestration.getThreadFamily", { threadId: "unknown-thread" }), "getThreadFamily")).toMatchObject({ threads: [] });
}, 30_000);

function joinState(root: string): string {
	// The bridge state dir lives beside the Harness's storage, as attachT3 expects it there.
	return `${root}/t3-state`;
}
