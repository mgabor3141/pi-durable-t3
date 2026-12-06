// What T3 0.1.14 added that this host does not do, refused by name on the wire (capabilities.md): the new WS methods
// (MCP gateway, agent tools, moving a thread to a linked environment or another workspace), the
// tool-overrides command, and the settings that would turn on or save what nothing here uses.
import { readFile, writeFile } from "node:fs/promises";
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

it("refuses T3 0.1.14's MCP gateway, agent tools and thread moves by name, and the settings that would use them", async () => {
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
			// with linked environments or `threadWorkspaceMoves`; none is advertised.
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

			// Settings: turning the gateway on, and adding an MCP server or a skill switch, globally or for a project, are
			// refused and leave the file as it was; a patch that adds nothing is a plain write.
			const file = join(stateDir, SETTINGS_FILE);
			const before = await readFile(file, "utf8").catch(() => "(none)");
			const stdio = { enabled: true, transport: { type: "stdio", command: "docs-mcp", args: [], env: [] } };
			const refuse = async (what: string, patch: unknown, message = "MCP servers and skills are not supported") => {
				const error = exitError(await ws.call("server.updateSettings", { patch }), what);
				expect(error, what).toMatchObject({ _tag: "ServerSettingsError" });
				expect(JSON.stringify(error), what).toContain(message);
			};
			const write = async (what: string, patch: unknown) => exitValue(await ws.call("server.updateSettings", { patch }), what) as Record<string, unknown>;
			await refuse("gateway on", { mcpGatewayEnabled: true }, "The MCP gateway is not supported by pi-durable-t3");
			await refuse("an MCP server", { mcpServers: { docs: stdio } });
			await refuse("a skill off", { disabledSkills: ["review"] });
			await refuse("a project's MCP server", { projectSettingsOverrides: { p: { mcpServers: { docs: stdio } } } });
			await refuse("a project's skill switch", { projectSettingsOverrides: { p: { disabledSkills: { review: true } } } });
			expect(await readFile(file, "utf8").catch(() => "(none)"), "a refused patch writes nothing").toBe(before);
			expect(
				await write("nothing added", { mcpGatewayEnabled: false, mcpServers: { gone: null }, disabledSkills: [], projectSettingsOverrides: { p: { mcpServers: {}, disabledSkills: {} } } }),
			).toMatchObject({ mcpGatewayEnabled: false, mcpServers: {}, disabledSkills: [] });

			// What a hand edit put in the file can be written back as it is (the web app writes a project's whole entry,
			// spread from the stored one), turned off, and removed; turning it on again or adding to it is refused.
			const project = { mcpServers: { docs: { enabled: false } }, disabledSkills: { review: true } };
			await writeFile(file, JSON.stringify({ mcpGatewayEnabled: true, mcpServers: { docs: stdio }, disabledSkills: ["review"], projectSettingsOverrides: { p: project } }));
			expect(await write("written back, with another key", { mcpGatewayEnabled: true, mcpServers: { docs: stdio }, disabledSkills: ["review"], projectSettingsOverrides: { p: { ...project, sidebarAutoSettleAfterDays: 3 } } })).toMatchObject({
				mcpGatewayEnabled: true,
				mcpServers: { docs: stdio },
				disabledSkills: ["review"],
				projectSettingsOverrides: { p: { ...project, sidebarAutoSettleAfterDays: 3 } },
			});
			await refuse("a second server", { mcpServers: { more: stdio } });
			await refuse("a server changed", { mcpServers: { docs: { ...stdio, transport: { ...stdio.transport, command: "other-mcp" } } } });
			await refuse("a second skill", { disabledSkills: ["review", "lint"] });
			await refuse("a project's skill turned on", { projectSettingsOverrides: { p: { ...project, disabledSkills: { review: false } } } });
			await refuse("a project's second server", { projectSettingsOverrides: { p: { ...project, mcpServers: { ...project.mcpServers, more: { enabled: false } } } } });
			expect(await write("a server off", { mcpServers: { docs: { ...stdio, enabled: false } } })).toMatchObject({ mcpServers: { docs: { ...stdio, enabled: false } } });
			await refuse("a server on again", { mcpServers: { docs: stdio } });
			expect(await write("the gateway off", { mcpGatewayEnabled: false })).toMatchObject({ mcpGatewayEnabled: false });
			await refuse("the gateway on again", { mcpGatewayEnabled: true }, "The MCP gateway is not supported by pi-durable-t3");
			const removed = await write("removed", { mcpServers: { docs: null }, disabledSkills: [], projectSettingsOverrides: { p: { sidebarAutoSettleAfterDays: 3 } } });
			expect(removed).toMatchObject({ mcpServers: {}, disabledSkills: [], projectSettingsOverrides: { p: { sidebarAutoSettleAfterDays: 3 } } });
			const kept = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
			expect(Object.keys(kept).filter((key) => ["mcpGatewayEnabled", "mcpServers", "disabledSkills"].includes(key)), "the file holds none of them").toEqual([]);
			expect(kept.projectSettingsOverrides).toEqual({ p: { sidebarAutoSettleAfterDays: 3 } });
		} finally {
			ws.close();
		}
	} finally {
		await t3.close();
	}
}, 60_000);

// T3 0.1.9's text generators (Settings → Providers): adding one, or changing one, is refused by name, as nothing here
// would run it. Only a hand edit puts one in the file; removing it (`null`, T3's `mergeSettingsEntries`) and writing back
// what the file holds pass, and so does switching one off: the rule of the MCP servers and skills above.
it("refuses adding or changing a text generator; removing one, switching it off and writing back what is stored pass", async () => {
	const port = 5640;
	const f = await makeThreads({ projects: [{ id: "p" }] });
	const stateDir = join(f.root, "t3-state");
	const t3 = await attachT3(f.harness, { models: f.model.models, stateDir, env: new NodeExecutionEnv({ cwd: f.root }), listen: { host: "127.0.0.1", port } });
	try {
		expect(await waitListening(port), "the test facet is listening").toBe(true);
		const ws = await connectWs(port, await pair(port, mintPairingCode(stateDir).code));
		try {
			const file = join(stateDir, SETTINGS_FILE);
			const generator = { kind: "openaiCompatible", baseUrl: "http://127.0.0.1:5641/v1", apiKey: "", enabled: true };
			const refuse = async (what: string, patch: unknown) => {
				const before = await readFile(file, "utf8").catch(() => "(none)");
				const error = exitError(await ws.call("server.updateSettings", { patch }), what);
				expect(error, what).toMatchObject({ _tag: "ServerSettingsError" });
				expect(JSON.stringify(error), what).toContain("Text generators are not supported by pi-durable-t3.");
				expect(await readFile(file, "utf8").catch(() => "(none)"), `${what}: a refused patch writes nothing`).toBe(before);
			};
			const write = async (what: string, patch: unknown) => exitValue(await ws.call("server.updateSettings", { patch }), what) as Record<string, unknown>;
			await refuse("a generator added", { textGenerators: { local: generator } });
			await writeFile(file, JSON.stringify({ textGenerators: { local: generator } }));
			expect(await write("written back as stored", { textGenerators: { local: generator } })).toMatchObject({ textGenerators: { local: generator } });
			await refuse("a generator changed", { textGenerators: { local: { ...generator, baseUrl: "http://127.0.0.1:5642/v1" } } });
			await refuse("a second generator", { textGenerators: { local: generator, other: generator } });
			// The web app's switch sends the stored entry with `enabled` flipped (`TextGeneratorsSettings.tsx`): off passes, on again does not.
			expect(await write("switched off", { textGenerators: { local: { ...generator, enabled: false } } })).toMatchObject({ textGenerators: { local: { ...generator, enabled: false } } });
			await refuse("switched on again", { textGenerators: { local: generator } });
			expect(await write("removed", { textGenerators: { local: null } })).toMatchObject({ textGenerators: {} });
			expect((JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>).textGenerators, "the file holds none").toBeUndefined();
		} finally {
			ws.close();
		}
	} finally {
		await t3.close();
	}
}, 60_000);
