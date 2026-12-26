// T3's command ingress over this host: `orchestration.dispatchCommand`'s commands (`OrchestrationV2Command`), applied with
// the provenance of whoever sent them. The `/ws` adapter sends a person's commands (`user`, the client's surface); an
// agent's tools will send their own. One place maps a command to the bridge, as T3's `ThreadManagementService.dispatch`
// is the one place both its WebSocket and its MCP server go through.
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import { DateTime } from "effect";
import type { Bridge } from "./bridge.ts";
import { CommandError } from "./bridge.ts";
import type { Logger } from "./logging.ts";
import type { HostCommandClient } from "./host-command.ts";
import { automaticDelivery } from "./notices.ts";
import { unsupportedMessage } from "./unsupported.ts";
import type { WsPayload } from "./ws-types.ts";
import type { Provenance } from "../threads.ts";

/** A dispatched command, as the contract decoded it. */
export type DispatchCommand = WsPayload<"orchestration.dispatchCommand">;

/** Commands acknowledged without host state: the receipt T3's server writes once a child's report was handed to the
 * parent's provider (`EffectWorker.ts`), which no client sends. Everything else unknown fails. */
const SIDEBAR_NO_OPS = new Set(["notification.delivery.accept"]);

/** The image and file attachments of a command (the persisted records the client sent), shaped for
 * `Bridge.sendMessage`. Unknown attachment types are dropped. */
export function attachmentRecords(attachments: unknown): { type?: "image" | "file"; id: string; name: string; mimeType: string; sizeBytes: number }[] | undefined {
	if (!Array.isArray(attachments)) return undefined;
	const records = attachments
		.filter((a): a is Record<string, unknown> => typeof a === "object" && a !== null && typeof a.id === "string" && (a.type === "image" || a.type === "file"))
		.map((a) => ({ type: a.type as "image" | "file", id: a.id as string, name: String(a.name ?? (a.type === "file" ? "file" : "image")), mimeType: String(a.mimeType ?? "application/octet-stream"), sizeBytes: Number(a.sizeBytes ?? 0) }));
	return records.length > 0 ? records : undefined;
}

/** The provenance T3's WebSocket gives a person's command: the client's own `creationSource` when the command carries
 * one, else the web app (`ws.ts`, `withCreationProvenance`). */
export function clientProvenance(command: DispatchCommand): Provenance {
	const source = "creationSource" in command ? (command as { creationSource?: Provenance["creationSource"] }).creationSource : undefined;
	return { createdBy: "user", creationSource: source ?? "web" };
}

/** The refusal of a model picked for one queued message (T3 0.1.12's `queued-run.edit` with `modelSelection`). */
export const QUEUED_MODEL_UNSUPPORTED =
	"Choosing a model for one queued message is not supported by pi-durable-t3: a queued message runs on the thread's model when it starts. Change the thread's model instead.";

/** Whether two model selections name the same model with the same options, in any order. */
function sameSelection(left: { readonly model: string; readonly options?: readonly { readonly id: string; readonly value: unknown }[] | undefined }, right: { readonly model: string; readonly options?: readonly { readonly id: string; readonly value: unknown }[] | undefined }): boolean {
	const options = (selection: typeof left) => JSON.stringify((selection.options ?? []).map((option) => [option.id, option.value]).toSorted(([a], [b]) => String(a).localeCompare(String(b))));
	return left.model === right.model && options(left) === options(right);
}

/** Apply one command once per `commandId` — durably, through the host's receipts — and answer the sequence the client
 * orders its stream by. */
/** T3's refusal to let a person edit, steer with or send now an automatic delivery: a queued run whose message is a
 * child's report or question. The queue takes a run by its bare number as well as by its id (`ThreadQueue`), so either
 * names it here. */
function automaticQueued(projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">, runId: string): boolean {
	const run = projection.runs.find((candidate) => (candidate.id === runId || candidate.id === `q${runId}`) && candidate.status === "queued");
	return run !== undefined && automaticDelivery(projection, run);
}

export function dispatchCommand(bridge: Bridge, command: DispatchCommand, provenance: Provenance, log: Logger, client?: HostCommandClient): Promise<number> {
	return bridge.receipted(command.commandId, async () => {
		switch (command.type) {
			case "message.dispatch": {
				// T3 0.1.9's "start a new provider session without the thread's earlier context" (its /clear). The descriptor
				// does not advertise `freshContext`, so T3's client does not send it; a caller that does is told, since
				// sending the message with the old context would be the opposite of what it asked.
				if (command.freshContext === true) throw new CommandError("freshContext is not supported by pi-durable-t3: a thread keeps its context. Start a new thread instead.");
				await bridge.applySelection(command.threadId, command.modelSelection);
				// With serverResolvedCommandContext the client sends start_immediately plus a deliveryIntent
				// (steer/restart/auto); queued sends are queue_after_active. Older clients name the mode directly.
				const modeType = command.dispatchMode?.type ?? "start_immediately";
				const intent = command.deliveryIntent;
				const mode =
					modeType === "steer_active" || intent === "steer" || intent === "auto"
						? "steer"
						: modeType === "restart_active" || intent === "restart"
							? "restart"
							: modeType === "queue_after_active"
								? "queue"
								: "start";
				const attachments = attachmentRecords(command.attachments);
				await bridge.sendFromOutside({
					threadId: command.threadId,
					commandId: command.commandId,
					messageId: command.messageId,
					text: command.text,
					mode,
					provenance,
					...(client === undefined ? {} : { client }),
					...(typeof command.titleSeed === "string" ? { titleSeed: command.titleSeed } : {}),
					...(attachments === undefined ? {} : { attachments }),
					...(command.context === undefined ? {} : { context: command.context }),
					...(command.manualContinuationOfRunId === undefined ? {} : { continuationOf: command.manualContinuationOfRunId }),
				});
				break;
			}
			case "run.interrupt":
			case "thread.stop":
				// A person's Stop: every command here is a client's. An agent stops a thread through its tools
				// (`ThreadOps.interrupt`, `Orchestration.cancel`), which say so themselves.
				await bridge.interrupt(command.threadId);
				break;
			case "queued-run.cancel":
				await bridge.cancelQueued(command.threadId, command.runId);
				break;
			case "queued-run.edit": {
				const { projection } = await bridge.projection(command.threadId);
				if (automaticQueued(projection, command.runId)) throw new CommandError("Automatic completion deliveries cannot be edited.");
				// T3 0.1.12's edit carries a model the user picked for the message (T3 pins the queued run to it). A queued
				// message here runs on the thread's model when it starts, so only the thread's own selection is taken; another
				// is refused before anything changes.
				if (command.modelSelection !== undefined && !sameSelection(command.modelSelection, projection.thread.modelSelection)) {
					throw new CommandError(QUEUED_MODEL_UNSUPPORTED);
				}
				await bridge.editQueued(command.threadId, command.runId, command.text, attachmentRecords(command.attachments));
				break;
			}
			case "queued-message.promote-to-steer":
				if (automaticQueued((await bridge.projection(command.threadId)).projection, command.queuedRunId)) throw new CommandError("Automatic completion deliveries cannot be promoted to Steer.");
				await bridge.promoteQueued(command.threadId, command.queuedRunId);
				break;
			case "queued-run.start":
				// T3 refuses "Send now" that names an automatic delivery, in the words of its other refusals of that command.
				if (automaticQueued((await bridge.projection(command.threadId)).projection, command.runId)) throw new CommandError("A queued user message can only be sent now while the thread is stopped.");
				await bridge.startQueued(command.threadId, command.runId, command.commandId);
				break;
			case "queue.resume":
				await bridge.startQueued(command.threadId, undefined, command.commandId);
				break;
			case "thread.settle":
				await bridge.sidebar.settle(command.threadId, command.expectedLatestRunId);
				break;
			case "thread.unsettle":
				await bridge.sidebar.unsettle(command.threadId, command.restoreUnsettledAt);
				break;
			case "thread.tag.set":
				await bridge.sidebar.setTag(command.threadId, command.tag, command.tagged);
				break;
			case "thread.archive":
				await bridge.sidebar.archive(command.threadId);
				break;
			case "thread.unarchive":
				await bridge.sidebar.unarchive(command.threadId);
				break;
			case "thread.snooze":
				await bridge.sidebar.snooze(command.threadId, command.snoozedUntil);
				break;
			case "thread.unsnooze":
				await bridge.sidebar.unsnooze(command.threadId);
				break;
			case "thread.visit":
				await bridge.sidebar.visit(command.threadId, command.visitedAt, command.opened === true, command.searchQuery);
				break;
			case "thread.mark-unread":
				await bridge.sidebar.markUnread(command.threadId);
				break;
			case "thread.pin":
				await bridge.sidebar.pin(command.threadId, command.orderKey);
				break;
			case "thread.unpin":
				await bridge.sidebar.unpin(command.threadId);
				break;
			case "thread.pin.reorder":
				await bridge.sidebar.reorder(command.threadId, "pinned", command.orderKey);
				break;
			case "thread.active.reorder":
				await bridge.sidebar.reorder(command.threadId, "active", command.orderKey);
				break;
			case "thread.auto-settle.set":
				await bridge.sidebar.setAutoSettle(command.threadId, command.enabled);
				break;
			case "thread.auto-settle":
				await bridge.sidebar.autoSettle(
					command.threadId,
					DateTime.toEpochMillis(command.snapshotAt),
					command.settledAt === undefined ? undefined : DateTime.toEpochMillis(command.settledAt),
				);
				break;
			case "thread.model-selection.set":
				await bridge.applySelection(command.threadId, command.modelSelection);
				break;
			case "checkpoint.rollback":
				await bridge.rollback({
					threadId: command.threadId,
					commandId: command.commandId,
					checkpointId: command.checkpointId,
					restoreFiles: command.restoreFiles === true,
				});
				break;
			case "thread.delete":
				await bridge.deleteThread(command.threadId, { onlyIfUnused: command.onlyIfUnused === true });
				break;
			case "thread.metadata.update":
				await bridge.updateThreadMetadata(command);
				break;
			case "thread.create":
				// Checked first, so a create refused for its selection makes no thread; one for a thread that exists already (a
				// retry whose first try made it) is not checked again.
				if (!bridge.hasThread(command.threadId)) bridge.checkSelection(command.modelSelection);
				await bridge.createThread({ threadId: command.threadId, projectId: command.projectId, title: command.title, provenance });
				await bridge.applySelection(command.threadId, command.modelSelection);
				break;
			case "thread.fork":
				await bridge.forkThread({
					sourceThreadId: command.sourceThreadId,
					targetThreadId: command.targetThreadId,
					...(command.sourcePoint.type === "run" ? { runId: command.sourcePoint.runId } : {}),
					...(command.title === undefined ? {} : { title: command.title }),
					...(command.sideChat === true ? { sideChat: true } : {}),
					provenance,
				});
				break;
			case "thread.merge_back":
				await bridge.mergeBack({ sourceThreadId: command.sourceThreadId, targetThreadId: command.targetThreadId, sourcePoint: command.sourcePoint });
				break;
			// T3's answer to a card: the agent's questions (`ask_user`), or an approval a host's gate asked for
			// (`approvals.ts`). pi runs tools without approvals of its own.
			case "runtime-request.respond": {
				if (command.decision !== undefined && bridge.approvals.owns(command.requestId)) {
					await bridge.approvals.respond({ threadId: command.threadId, requestId: command.requestId, decision: command.decision, ...(command.feedback === undefined ? {} : { feedback: command.feedback }) });
					break;
				}
				if (!bridge.userInput.owns(command.requestId)) throw new CommandError(`Runtime request ${command.requestId} is no longer pending.`);
				if (command.answers === undefined) throw new CommandError("A question is answered, not approved: send answers, not a decision.");
				const attachmentsByQuestionId = command.attachmentsByQuestionId;
				const withAttachments = attachmentsByQuestionId !== undefined && Object.values(attachmentsByQuestionId).some((attached) => attached.length > 0);
				await bridge.userInput.respond({
					threadId: command.threadId,
					requestId: command.requestId,
					answers: command.answers,
					...(withAttachments ? { attachmentsByQuestionId } : {}),
				});
				// T3 ends a snooze when a question is answered, as when a secret is saved: the thread's agent goes on.
				await bridge.sidebar.wakeForSavedSecret(command.threadId);
				break;
			}
			case "thread.user-input.dismiss":
				if (!bridge.userInput.owns(command.requestId)) throw new CommandError(unsupportedMessage(command.type));
				await bridge.userInput.respond({ threadId: command.threadId, requestId: command.requestId });
				break;
			case "thread.runtime-mode.set":
				if (command.runtimeMode !== "full-access") throw new CommandError("pi runs tools without approvals; full-access is the only mode.");
				break;
			case "thread.interaction-mode.set":
				if (command.interactionMode !== "default") throw new CommandError("Plan mode is not supported by pi-durable-t3.");
				break;
			default:
				if (!SIDEBAR_NO_OPS.has(command.type)) throw new CommandError(unsupportedMessage(command.type));
				// A delivery receipt for a push this host never sent: accepting it changes nothing.
				log.info("command accepted without effect", { type: command.type });
		}
		return bridge.nextSequence();
	});
}
