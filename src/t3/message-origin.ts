// Who sent a message that no person typed: another thread's agent, an MCP agent, an automation, a scheduled task or a
// plugin. The bridge derives the runtime origin (and its default name/id); an integrator's `messagePrefix` turns it
// into a sender block, optionally overridden by its own configuration.
/** The sender kinds a non-person origin can name. */
export type MessageOriginKind = "agent" | "subagent" | "automation" | "task" | "plugin" | "system";

/** A message's non-person origin: `key` is the configuration key (`thread:<id>`, `mcp-client:<session>`, ...), `id` the
 * runtime id (thread, auth session, task or automation name) and `name` the runtime default display name when known. */
export interface MessageOrigin {
	readonly kind: MessageOriginKind;
	readonly key: string;
	/** Other configuration keys tried when `key` is not configured, e.g. `mcp:<label>` for an MCP client. */
	readonly aliases?: readonly string[];
	readonly id: string;
	readonly name?: string;
}
