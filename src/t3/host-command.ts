// Public: kept apart from the bridge config (which reaches the settings store and T3's contracts), so the declarations
// an integrator imports stay free of the vendored contracts (`build/prune-types.mjs`).

/**
 * A slash command of the integrator's own: listed in T3's composer menu, and answered in the thread it is sent in as
 * `/context` is, shown there and kept nowhere (never sent to the model, gone after a restart). It runs only for a
 * message a person typed in a client: from an agent, an outside client or a scheduled task the same text is a message
 * for the model. A command that throws is answered with its error's message.
 */
/** The paired client a command or message came from: its session id, and its label when T3 recorded one. */
export type HostCommandClient = {
	readonly sessionId: string;
	readonly label?: string;
};

export type HostCommand = {
	/** Without the slash: lowercase letters, digits and dashes. */
	readonly name: string;
	readonly description: string;
	/** What may follow the name, for the composer's hint. */
	readonly hint?: string;
	/** The answer, as Markdown, for the thread the command was sent in; `argument` is what followed the name, trimmed. */
	run(input: { readonly threadId: string; readonly argument: string; readonly client?: HostCommandClient }): Promise<string>;
};
