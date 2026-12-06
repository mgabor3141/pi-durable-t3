// What T3 0.1.14 added that this host does not do, refused by name on the wire (capabilities.md): the new WS methods
// (MCP gateway, agent tools, moving a thread to a linked environment or another workspace, the preview theme), the
// tool-overrides command, and the settings that would turn on or save what nothing here uses.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { attachT3, mintPairingCode, type RpcCallStub } from "../src/bridge.ts";
import { SETTINGS_FILE } from "../src/settings.ts";
import { connectWs, exitError, exitValue, pair, waitListening, type Frame } from "./ws-rpc.ts";
import { makeThreads } from "./threads-harness.ts";

const PORT = 4897;

/** The message a refusal dies with (a `CommandError` defect, as every unimplemented method's). */
function dieMessage(frame: Frame): string {
	const cause = (frame.exit?.cause as { _tag: string; defect?: { message?: string } }[] | undefined)?.[0];
	expect(frame.exit?._tag, JSON.stringify(frame).slice(0, 400)).toBe("Failure");
	expect(cause?._tag).toBe("Die");
	return String(cause?.defect?.message);
}

it("refuses T3 0.1.14's MCP gateway, agent tools, thread moves and preview theme by name, and the settings that would use them", async () => {
	const f = await makeThreads({ projects: [{ id: "p" }] });
	const stateDir = join(f.root, "t3-state");
	const stubs: RpcCallStub[] = [];
	const t3 = await attachT3(f.harness, {
		models: f.model.models,
		stateDir,
		env: new NodeExecutionEnv({ cwd: f.root }),
		listen: { host: "127.0.0.1", port: PORT },
		rpcLog: { onStubbed: (call) => stubs.push(call) },
	});
	try {
		expect(await waitListening(PORT), "the test facet is listening").toBe(true);
		const ws = await connectWs(PORT, await pair(PORT, mintPairingCode(stateDir).code));
		try {
			// No client asks these: the gateway and Tools only while `mcpGatewayEnabled` is on (refused below), moves only
			// with linked environments or `threadWorkspaceMoves`, the theme only with `htmlPreviewTheme`; none is advertised.
			const calls: [string, unknown][] = [
				["mcpGateway.servers", {}],
				["mcpGateway.serverIcons", {}],
				["mcpGateway.signIn.start", { server: "docs" }],
				["mcpGateway.signIn.complete", { server: "docs", callbackUrl: "http://localhost/callback" }],
				["mcpGateway.signOut", { server: "docs" }],
				["tools.list", {}],
				["tools.agentMcpServers", {}],
				["threadHandoff.options", { threadId: "t" }],
				["threadHandoff.start", { threadId: "t", environmentId: "elsewhere" }],
				["threadHandoff.cancel", { threadId: "t" }],
				["threadHandoff.adopt", { threadId: "t" }],
				["threads.moveWorkspace", { threadId: "t", target: { type: "scratch" } }],
				["subscribeHtmlPreviewTheme", { threadId: "t", theme: { appearance: "light", colors: {} } }],
			];
			for (const [method, payload] of calls) {
				expect(dieMessage(await ws.call(method, payload)), method).toBe(`${method} is not supported by pi-durable-t3.`);
				expect(stubs.map((call) => call.method), method).toContain(method);
			}

			// The one new command a client may send: a thread's own MCP server and skill switches.
			const overrides = exitError(
				await ws.call("orchestration.dispatchCommand", { type: "thread.tool-overrides.set", commandId: "c-tools", threadId: "t", toolOverrides: { mcpServers: { docs: true } } }),
				"tool overrides",
			);
			expect(overrides).toMatchObject({ _tag: "OrchestrationV2DispatchCommandError", message: "thread.tool-overrides.set is not supported by pi-durable-t3." });

			// Settings: the gateway on, and any MCP server or skill switch, globally or for a project, are refused and leave
			// the file as it was; a patch that names none is a plain write.
			const file = join(stateDir, SETTINGS_FILE);
			const before = await readFile(file, "utf8").catch(() => "(none)");
			const stdio = { enabled: true, transport: { type: "stdio", command: "docs-mcp", args: [], env: [] } };
			const refused: [string, unknown, string][] = [
				["gateway on", { mcpGatewayEnabled: true }, "The MCP gateway is not supported by pi-durable-t3"],
				["an MCP server", { mcpServers: { docs: stdio } }, "MCP servers and skills are not supported"],
				["an MCP server removed", { mcpServers: { docs: null } }, "MCP servers and skills are not supported"],
				["a skill off", { disabledSkills: ["review"] }, "MCP servers and skills are not supported"],
				["a project's MCP server", { projectSettingsOverrides: { p: { mcpServers: { docs: stdio } } } }, "MCP servers and skills are not supported"],
				["a project's skill switch", { projectSettingsOverrides: { p: { disabledSkills: { review: true } } } }, "MCP servers and skills are not supported"],
			];
			for (const [what, patch, message] of refused) {
				const error = exitError(await ws.call("server.updateSettings", { patch }), what);
				expect(error, what).toMatchObject({ _tag: "ServerSettingsError" });
				expect(JSON.stringify(error), what).toContain(message);
			}
			expect(await readFile(file, "utf8").catch(() => "(none)"), "a refused patch writes nothing").toBe(before);
			const written = exitValue(
				await ws.call("server.updateSettings", { patch: { mcpGatewayEnabled: false, mcpServers: {}, disabledSkills: [], projectSettingsOverrides: { p: { mcpServers: {}, disabledSkills: {} } } } }),
				"nothing named",
			);
			expect(written).toMatchObject({ mcpGatewayEnabled: false, mcpServers: {}, disabledSkills: [] });
		} finally {
			ws.close();
		}
	} finally {
		await t3.close();
	}
}, 60_000);
