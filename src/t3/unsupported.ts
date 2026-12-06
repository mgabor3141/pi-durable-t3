// The refusals the UI shows verbatim, for a `/ws` method or a dispatched command this host does not implement.

/** T3 0.1.9's text generators: a model API named in T3's settings, for titles and other short texts. This host generates
 * those with one of pi's models, so one saved here would be picked in the UI and never used. */
export const TEXT_GENERATORS_UNSUPPORTED =
	"Text generators are not supported by pi-durable-t3. Add the model to pi (its models.json) and pick it as the text generation model.";

/** T3 0.1.12's workflows (Settings → Labs → Workflows): multi-step runs from files in the T3 home, which this host does
 * not run. Turned on, the web app would offer a workflows page whose every call is refused. */
export const WORKFLOWS_UNSUPPORTED = "Workflows are not supported by pi-durable-t3: it runs no workflow files.";

/** T3 0.1.14's Labs → MCP gateway: agents reach the HTTP MCP servers of T3's settings through T3, which signs them in.
 * This host gives its agent no MCP server from T3, so turned on, the web app would offer Settings → Tools and server
 * sign-ins whose every call is refused. */
export const MCP_GATEWAY_UNSUPPORTED = "The MCP gateway is not supported by pi-durable-t3: its agent's tools are set up on the host, not in T3.";

/** T3 0.1.14's MCP servers and switched-off skills, in the settings and per project: T3 adds the servers to every
 * provider session and hides the skills from it. This host's agent takes neither from T3, so saved here they would be
 * shown and never used. */
export const AGENT_TOOLS_UNSUPPORTED = "MCP servers and skills are not supported in pi-durable-t3's settings: its agent's tools are set up on the host, not in T3.";

const UNSUPPORTED: Record<string, string> = {
	"thread.user-input.dismiss": "There is no question of that id to dismiss.",
	"provider.switch": "pi is the only provider.",
	"server.updateProvider": "This host does not update itself from T3: update it where it is installed.",
	"queued-run.reorder": "Reordering queued messages is not supported by pi-durable-t3: the queue keeps the order messages were sent in.",
	"subagent.stop": "Stopping one subagent card is not supported by pi-durable-t3: a child is a thread of its own, so stop that thread.",
	// Self-update RPCs. The descriptor advertises no `serverSelfUpdate` capability, so a client offers a manual
	// relaunch command and never sends these; if one arrives (a hand-built client, a future default), refuse it
	// honestly: the bridge is not a T3 install and updates by updating itself on the host, not over the wire.
	"server.updateServer": "pi-durable-t3 does not self-update. Update pi-durable-t3 and re-run `pnpm setup:t3` on the host.",
	"server.updateServerWithProgress": "pi-durable-t3 does not self-update. Update pi-durable-t3 and re-run `pnpm setup:t3` on the host.",
	"server.commitDesktopUpdate": "This server is not supervised by the T3 Code desktop app; there is no desktop update to commit.",
	// T3 0.1.9.
	"server.listTextGeneratorModels": TEXT_GENERATORS_UNSUPPORTED,
	"orchestration.subscribePromptSuggestion": "Prompt suggestions come from Claude and Codex sessions; pi has none.",
	"server.reclaimDatabaseSpace": "pi-durable-t3 keeps no T3 database; its storage is pi-durable's.",
	"provider.auth.removeMethod": "pi's credentials are managed on the host, not from T3.",
};

/** The refusal the UI shows verbatim: the one written for the call, else a flat refusal that names it. */
export function unsupportedMessage(type: string): string {
	if (UNSUPPORTED[type] !== undefined) return UNSUPPORTED[type];
	return `${type} is not supported by pi-durable-t3.`;
}
