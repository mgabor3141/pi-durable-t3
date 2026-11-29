// The `messageContext` hook: its types, and how an integrator reads back what it stored (`messageContextData`). Apart
// from the facet config, so the published declarations reach no internals.
import type { JsonValue } from "@earendil-works/chord/json";
import type { ConversationId } from "@earendil-works/pi-durable";

/** A message a run is about to answer, as `T3Attachment.messageContext`'s hook sees it. */
export type MessageContextRequest = {
	readonly threadId: string;
	/** The thread's head conversation. */
	readonly conversationId: ConversationId;
	/** The message as it was sent. */
	readonly text: string;
	/**
	 * Whether no message before this one was given context since the model's context began: a thread's first message,
	 * the first after a compaction (which took what earlier messages were given out of the context), or a later one
	 * when those before it got none (nothing was found for them, or the wait ran out). An integrator that gives
	 * context once a context (recalled memories) answers only these.
	 */
	readonly opensContext: boolean;
	/** Aborted when the run stops waiting (`MESSAGE_CONTEXT_TIMEOUT_MS`), or is stopped. */
	readonly signal: AbortSignal;
};

/** Context for the model about one message, and how T3 shows it. */
export type MessageContextAnswer = {
	/** What the model gets with the message: stored with it, outside the message's own text and thread search. */
	readonly text: string;
	/**
	 * The row T3 shows right after the message, so the user sees what the model was given: a tool call named `name`
	 * with `input` (a few words on the context, such as how much there is; T3 opens a row only when it has an input),
	 * whose output is `text`. No tool ran; the agent did not call it.
	 */
	readonly shownAs: { readonly name: string; readonly input: { readonly [key: string]: JsonValue } };
	/**
	 * Kept with the stored block for the integrator to read back later (`messageContextData`), such as the ids of what
	 * was injected. Never sent to the model or shown.
	 */
	readonly data?: JsonValue;
};

/** A message's stored context blocks, as the bridge writes them (a text block, hidden, with `shownAs`): in the
 * context edit that adds them to the message (`message-contexts.ts`), or, from before those, in the message itself. */
type StoredContextBlock = { readonly type: "text"; readonly hidden: true; readonly shownAs: object; readonly data?: JsonValue };

/**
 * The `data` of the context blocks in an entry's messages (`MessageContextAnswer.data`), oldest first: what an
 * integrator stored with each message's context, read back from the transcript (for example the entries still in the
 * model's context, `Conversation.context()`).
 */
export function messageContextData(entry: {
	readonly model?: readonly { readonly role: string; readonly content?: unknown }[];
	readonly edits?: readonly { readonly messages?: readonly { readonly role: string; readonly content?: unknown }[] }[];
}): JsonValue[] {
	const found: JsonValue[] = [];
	for (const message of [...(entry.model ?? []), ...(entry.edits ?? []).flatMap((edit) => edit.messages ?? [])]) {
		if (message.role !== "user" || !Array.isArray(message.content)) continue;
		for (const block of message.content as Partial<StoredContextBlock>[]) {
			if (block.type === "text" && block.hidden === true && typeof block.shownAs === "object" && block.data !== undefined) found.push(block.data);
		}
	}
	return found;
}

/**
 * Context for the model about one message, such as memories recalled for it, or `undefined` for none. Stored as part
 * of the message, not added per request, so the provider's prompt cache holds.
 */
export type MessageContext = (request: MessageContextRequest) => Promise<MessageContextAnswer | undefined>;
