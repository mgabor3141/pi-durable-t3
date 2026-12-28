// T3's shell stream (`apps/server/src/orchestration-v2/ShellStream.ts`): snapshot trimming, cursor resume wire
// options, and sparse delta delivery. The bridge owns the shell rows; this module only shapes the wire and plans
// what a resuming subscriber receives.
import { createHash } from "node:crypto";
import * as DateTime from "effect/DateTime";
import {
	isLiveSubagentShell,
	type OrchestrationProjectShell,
	type OrchestrationV2ShellHttpSnapshot,
	type OrchestrationV2ShellSnapshot,
	type OrchestrationV2ShellStreamItem,
	type OrchestrationV2ThreadShell,
	type OrchestrationV2ThreadShellPatch,
} from "@t3tools/contracts";

export type ShellItem = Extract<OrchestrationV2ShellStreamItem, { readonly sequence: number }>;
export type ShellSnapshotItem = Extract<OrchestrationV2ShellStreamItem, { readonly kind: "snapshot" }>;

/** What a shell subscriber with a cursor should receive before live items. */
export type ShellResumePlan =
	| { readonly kind: "snapshot" }
	| { readonly kind: "head"; readonly throughSequence: number }
	| { readonly kind: "replay"; readonly items: readonly ShellItem[]; readonly throughSequence: number };

/** The snapshot fields a client can opt into (`omitIdleSubagents`, `compactShell`, `compactIds`). */
export interface ShellSnapshotOptions {
	readonly omitIdleSubagents?: boolean;
	readonly compactShell?: boolean;
	readonly compactIds?: boolean;
}

export interface ShellWireOptions extends ShellSnapshotOptions {
	readonly acceptShellDeltas?: boolean;
	readonly omitOlderSettled?: boolean;
}

const UNCHANGED_THREAD_SHELL_RESEND_MS = 5_000;
const MAX_SHELL_PATCH_FIELDS = 12;

function subagentChainIds(threads: ReadonlyArray<OrchestrationV2ThreadShell>): ReadonlySet<string> {
	const byId = new Map(threads.map((thread) => [thread.id as string, thread] as const));
	const kept = new Set<string>();
	for (const thread of threads) {
		if (thread.lineage.relationshipToParent !== "subagent" || !isLiveSubagentShell(thread)) continue;
		let current: OrchestrationV2ThreadShell | undefined = thread;
		while (current !== undefined && current.lineage.relationshipToParent === "subagent" && !kept.has(current.id as string)) {
			kept.add(current.id as string);
			const parentId: string | null = current.lineage.parentThreadId as string | null;
			current = parentId === null ? undefined : byId.get(parentId as string);
		}
	}
	return kept;
}

/** T3's `omitIdleSubagents`: keep live subagents and the chain above them; listed threads stay. */
export function trimShellSnapshot(snapshot: OrchestrationV2ShellSnapshot, omitIdleSubagents: boolean): OrchestrationV2ShellSnapshot {
	if (!omitIdleSubagents) return snapshot;
	const kept = subagentChainIds(snapshot.threads);
	const threads = snapshot.threads.filter((thread) => thread.lineage.relationshipToParent !== "subagent" || kept.has(thread.id as string));
	return threads.length === snapshot.threads.length ? snapshot : { ...snapshot, threads };
}

export function projectIdentitiesDigest(projects: ReadonlyArray<Pick<OrchestrationProjectShell, "id" | "repositoryIdentity">>): string {
	const hash = createHash("sha256");
	for (const project of projects) hash.update(JSON.stringify([project.id, project.repositoryIdentity ?? null]));
	return hash.digest("base64url");
}

export function wireSnapshot(snapshot: OrchestrationV2ShellSnapshot, options: ShellSnapshotOptions): ShellSnapshotItem {
	return {
		kind: "snapshot",
		snapshot,
		...(options.compactShell === true ? { compactShell: true as const } : {}),
		...(options.compactIds === true ? { idTable: true as const } : {}),
	};
}

export function httpShellSnapshot(snapshot: OrchestrationV2ShellSnapshot, options: ShellSnapshotOptions): OrchestrationV2ShellHttpSnapshot {
	return {
		...snapshot,
		projectIdentities: projectIdentitiesDigest(snapshot.projects),
		...(options.compactShell === true ? { compactShell: true as const } : {}),
		...(options.compactIds === true ? { idTable: true as const } : {}),
	};
}

function shellValuesEqual(left: unknown, right: unknown): boolean {
	if (Object.is(left, right)) return true;
	if (left === null || right === null || typeof left !== "object" || typeof right !== "object") return false;
	if (DateTime.isDateTime(left) && DateTime.isDateTime(right)) return DateTime.toEpochMillis(left) === DateTime.toEpochMillis(right);
	if (Array.isArray(left) || Array.isArray(right)) {
		if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
		for (let index = 0; index < left.length; index++) if (!shellValuesEqual(left[index], right[index])) return false;
		return true;
	}
	const leftObject = left as Readonly<Record<string, unknown>>;
	const rightObject = right as Readonly<Record<string, unknown>>;
	let leftCount = 0;
	for (const key in leftObject) {
		if (!Object.hasOwn(leftObject, key) || leftObject[key] === undefined) continue;
		leftCount++;
		if (!shellValuesEqual(leftObject[key], rightObject[key])) return false;
	}
	let rightCount = 0;
	for (const key in rightObject) if (Object.hasOwn(rightObject, key) && rightObject[key] !== undefined) rightCount++;
	return leftCount === rightCount;
}

/** T3's `diffThreadShell`: a sparse patch, or null when a field disappeared or too many changed. */
export function diffThreadShell(previous: OrchestrationV2ThreadShell, next: OrchestrationV2ThreadShell): OrchestrationV2ThreadShellPatch | null {
	if (previous.id !== next.id) return null;
	const previousRecord = previous as Readonly<Record<string, unknown>>;
	const nextRecord = next as Readonly<Record<string, unknown>>;
	for (const key in previousRecord) {
		if (key === "id" || !Object.hasOwn(previousRecord, key)) continue;
		if (previousRecord[key] !== undefined && nextRecord[key] === undefined) return null;
	}
	const patch: Record<string, unknown> = {};
	let changed = 0;
	for (const key in nextRecord) {
		if (key === "id" || !Object.hasOwn(nextRecord, key)) continue;
		const value = nextRecord[key];
		if (value === undefined) continue;
		if (shellValuesEqual(previousRecord[key], value)) continue;
		changed++;
		if (changed > MAX_SHELL_PATCH_FIELDS) return null;
		patch[key] = value;
	}
	return patch as OrchestrationV2ThreadShellPatch;
}

function sameThreadShellIgnoringUpdatedAt(left: OrchestrationV2ThreadShell, right: OrchestrationV2ThreadShell): boolean {
	const leftObject = left as Readonly<Record<string, unknown>>;
	const rightObject = right as Readonly<Record<string, unknown>>;
	let leftCount = 0;
	for (const key in leftObject) {
		if (!Object.hasOwn(leftObject, key) || key === "updatedAt" || leftObject[key] === undefined) continue;
		leftCount++;
		if (!shellValuesEqual(leftObject[key], rightObject[key])) return false;
	}
	let rightCount = 0;
	for (const key in rightObject) if (Object.hasOwn(rightObject, key) && key !== "updatedAt" && rightObject[key] !== undefined) rightCount++;
	return leftCount === rightCount;
}

interface SentThread {
	readonly thread: OrchestrationV2ThreadShell;
	readonly sentAt: number;
}

/**
 * Per-subscriber wire transform: compact markers, and `acceptShellDeltas` sparse patches / cursor heartbeats.
 * `lastSent` is seeded by an authoritative snapshot; a resumed stream starts empty and fills from replayed rows.
 */
export class ShellWireTransform {
	readonly #options: ShellWireOptions;
	readonly #lastSent = new Map<string, SentThread>();

	constructor(options: ShellWireOptions) {
		this.#options = options;
	}

	#remember(thread: OrchestrationV2ThreadShell, now: number): void {
		this.#lastSent.delete(thread.id as string);
		this.#lastSent.set(thread.id as string, { thread, sentAt: now });
	}

	#fullThread(item: Extract<ShellItem, { readonly kind: "thread.updated" }>): OrchestrationV2ShellStreamItem {
		return { ...item, ...(this.#options.compactShell === true ? { compactShell: true as const } : {}) };
	}

	snapshot(snapshot: OrchestrationV2ShellSnapshot): ShellSnapshotItem {
		if (this.#options.acceptShellDeltas === true) {
			this.#lastSent.clear();
			const now = Date.now();
			for (const thread of snapshot.threads) this.#remember(thread, now);
		}
		return wireSnapshot(snapshot, this.#options);
	}

	item(item: ShellItem): OrchestrationV2ShellStreamItem | undefined {
		switch (item.kind) {
			case "project.updated":
				return { ...item, ...(this.#options.compactShell === true ? { compactShell: true as const } : {}) };
			case "project.removed":
				return item;
			case "thread.removed":
				this.#lastSent.delete(item.threadId as string);
				return item;
			case "thread.updated": {
				const now = Date.now();
				const thread = item.thread;
				const acknowledgesCommand = (item as { readonly acknowledgesCommand?: true }).acknowledgesCommand === true;
				if (item.location !== "active") {
					this.#lastSent.delete(thread.id as string);
					this.#remember(thread, now);
					return this.#fullThread(item);
				}
				const previous = this.#lastSent.get(thread.id as string);
				if (this.#options.acceptShellDeltas === true) {
					if (previous !== undefined) {
						const patch = diffThreadShell(previous.thread, thread);
						if (patch !== null) {
							const keys = Object.keys(patch);
							if (!acknowledgesCommand && now - previous.sentAt < UNCHANGED_THREAD_SHELL_RESEND_MS && (keys.length === 0 || (keys.length === 1 && keys[0] === "updatedAt"))) return undefined;
							this.#remember(thread, now);
							return keys.length === 0
								? ({ kind: "cursor", sequence: item.sequence } as OrchestrationV2ShellStreamItem)
								: ({
										kind: "thread.patched",
										sequence: item.sequence,
										location: item.location,
										threadId: thread.id,
										patch,
									} as OrchestrationV2ShellStreamItem);
						}
					}
					this.#remember(thread, now);
					return this.#fullThread(item);
				}
				if (previous !== undefined && !acknowledgesCommand && now - previous.sentAt < UNCHANGED_THREAD_SHELL_RESEND_MS && sameThreadShellIgnoringUpdatedAt(thread, previous.thread)) return undefined;
				this.#remember(thread, now);
				return this.#fullThread(item);
			}
			default:
				return item as OrchestrationV2ShellStreamItem;
		}
	}
}

