// The `messageContext` hook's types. Apart from the facet config, so the published declarations reach no internals.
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
	 * Whether nothing in the model's context before this message was given context: a thread's first message, the
	 * first after a compaction (which took what earlier messages were given out of the context, unless it kept one of
	 * them), or a later one when those before it got none (nothing was found for them, or the wait ran out). An
	 * integrator that gives context once a context (recalled memories) answers only these, and never has to look for
	 * what the context already holds.
	 */
	readonly opensContext: boolean;
	/**
	 * The summary the model's context begins with, as the model reads it, when a compaction wrote one: what the
	 * conversation was about before this message, for an integrator that looks context up by more than a short message.
	 */
	readonly summary?: string;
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
};

/**
 * Context for the model about one message, such as memories recalled for it, or `undefined` for none. Stored as part
 * of the message, not added per request, so the provider's prompt cache holds.
 */
export type MessageContext = (request: MessageContextRequest) => Promise<MessageContextAnswer | undefined>;
