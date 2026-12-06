// A value saved in the settings as sensitive is sent to clients blanked, as T3 sends it (`redactServerSettingsForClient`,
// `apps/server/src/serverSettings.ts`), and a client that writes back what it was shown keeps what is stored, as T3 keeps it
// (sec-bridge finding 5). Before, every paired client, a read-only one included, was sent the values as typed.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { attachT3, mintPairingCode } from "../src/bridge.ts";
import { SETTINGS_FILE } from "../src/settings.ts";
import { connectWs, exitValue, pair, waitListening, type Frame } from "./ws-rpc.ts";
import { makeThreads } from "./threads-harness.ts";

/** T3's `SECRET_REDACTED`: what a secret field is sent as. */
const REDACTED = "\u2022\u2022\u2022\u2022\u2022\u2022";

type Settings = Record<string, any>;

async function withHost(port: number, seed: Settings | undefined, run: (input: { ws: Awaited<ReturnType<typeof connectWs>>; file: string }) => Promise<void>) {
	const f = await makeThreads({ projects: [{ id: "p" }] });
	const stateDir = join(f.root, "t3-state");
	const file = join(stateDir, SETTINGS_FILE);
	// Before the host starts: the store reads the file at start, as a hand edit would be read.
	if (seed !== undefined) {
		await mkdir(stateDir, { recursive: true });
		await writeFile(file, JSON.stringify(seed));
	}
	const t3 = await attachT3(f.harness, { models: f.model.models, stateDir, env: new NodeExecutionEnv({ cwd: f.root }), listen: { host: "127.0.0.1", port } });
	try {
		expect(await waitListening(port), "the test facet is listening").toBe(true);
		const ws = await connectWs(port, await pair(port, mintPairingCode(stateDir).code));
		try {
			await run({ ws, file });
		} finally {
			ws.close();
		}
	} finally {
		await t3.close();
	}
}

const saved = async (file: string) => JSON.parse(await readFile(file, "utf8")) as Settings;
const configSettings = async (ws: Awaited<ReturnType<typeof connectWs>>) => (exitValue(await ws.call("server.getConfig", {}), "server.getConfig") as { settings: Settings }).settings;
const update = async (ws: Awaited<ReturnType<typeof connectWs>>, input: unknown, what: string) => exitValue(await ws.call("server.updateSettings", input), what) as Settings;
const streamed = (frames: Frame[]) => frames.flatMap((frame) => (frame.values ?? []) as { type: string; payload?: { settings?: Settings } }[]).filter((event) => event.type === "settingsUpdated");

it("a provider instance's sensitive variable is sent blanked, and writing back what was shown keeps it", async () => {
	await withHost(5782, undefined, async ({ ws, file }) => {
		const streamId = await ws.open("subscribeServerConfig", {});
		const instance = (environment: unknown[]) => ({ patch: {}, providerInstanceMutation: { operation: "upsert", instanceId: "review", instance: { driver: "codex", environment } } });
		const shownEnvironment = [
			{ name: "API_KEY", value: "", sensitive: true, valueRedacted: true },
			{ name: "PLAIN", value: "visible", sensitive: false },
		];

		const answer = await update(ws, instance([{ name: "API_KEY", value: "sk-review-secret", sensitive: true }, { name: "PLAIN", value: "visible", sensitive: false }]), "the instance saved");
		expect(answer.providerInstances.review.environment, "the write's answer").toEqual(shownEnvironment);
		expect((await configSettings(ws)).providerInstances.review.environment, "the config").toEqual(shownEnvironment);
		for (let i = 0; i < 60 && streamed(ws.chunks(streamId)).length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 50));
		expect(streamed(ws.chunks(streamId)).at(-1)?.payload?.settings?.providerInstances.review.environment, "the config stream").toEqual(shownEnvironment);
		expect(JSON.stringify(ws.frames()), "no frame carries the value").not.toContain("sk-review-secret");
		expect((await saved(file)).providerInstances.review.environment[0], "the file keeps it").toEqual({ name: "API_KEY", value: "sk-review-secret", sensitive: true });

		await update(ws, instance(shownEnvironment), "written back as shown");
		expect((await saved(file)).providerInstances.review.environment, "a redacted value keeps the stored one").toEqual([
			{ name: "API_KEY", value: "sk-review-secret", sensitive: true },
			{ name: "PLAIN", value: "visible", sensitive: false },
		]);
		await update(ws, instance([{ name: "API_KEY", value: "sk-typed-anew", sensitive: true }]), "a new value typed");
		expect((await saved(file)).providerInstances.review.environment, "a typed value replaces it").toEqual([{ name: "API_KEY", value: "sk-typed-anew", sensitive: true }]);
		await update(ws, instance([{ name: "API_KEY", value: "", sensitive: true }]), "the value cleared");
		expect((await saved(file)).providerInstances.review.environment, "an empty value without the marker clears it").toEqual([{ name: "API_KEY", value: "", sensitive: true }]);
	});
}, 60_000);

it("secret fields, an MCP server's sensitive variable and an observability URL are sent redacted, and written back keep what is stored", async () => {
	const generator = { kind: "openaiCompatible", baseUrl: "http://127.0.0.1:5783/v1", apiKey: "sk-generator", enabled: true };
	const server = { enabled: true, transport: { type: "stdio", command: "docs-mcp", args: [], env: [{ name: "TOKEN", value: "mcp-secret", sensitive: true }] } };
	const tracesUrl = "https://user:pass@collector.example/v1/traces?token=otlp-secret";
	const seed = {
		textGenerators: { local: generator },
		mcpServers: { docs: server },
		sourceControlHosts: { github: { tokens: { "github.com": "ghp_saved" } } },
		observability: { otlpTracesUrl: tracesUrl },
	};
	await withHost(5784, seed, async ({ ws, file }) => {
		const shown = await configSettings(ws);
		expect(shown.textGenerators.local).toEqual({ ...generator, apiKey: REDACTED });
		expect(shown.mcpServers.docs.transport.env).toEqual([{ name: "TOKEN", value: "", sensitive: true, valueRedacted: true }]);
		expect(shown.sourceControlHosts.github.tokens).toEqual({ "github.com": REDACTED });
		expect(shown.observability.otlpTracesUrl).not.toContain("otlp-secret");
		expect(shown.observability.otlpTracesUrl).not.toContain("pass");
		for (const value of ["sk-generator", "mcp-secret", "ghp_saved", "otlp-secret"]) expect(JSON.stringify(shown), value).not.toContain(value);

		// What the web app sends back is what it was shown: not refused as a change, and nothing stored is lost.
		const answer = await update(ws, { patch: { textGenerators: { local: shown.textGenerators.local }, mcpServers: { docs: shown.mcpServers.docs }, sourceControlHosts: { github: shown.sourceControlHosts.github }, observability: shown.observability } }, "written back as shown");
		expect(answer.textGenerators.local.apiKey, "the answer is redacted too").toBe(REDACTED);
		let file1 = await saved(file);
		expect(file1.textGenerators.local).toEqual(generator);
		expect(file1.mcpServers.docs).toEqual(server);
		expect(file1.sourceControlHosts.github.tokens).toEqual({ "github.com": "ghp_saved" });
		expect(file1.observability.otlpTracesUrl).toBe(tracesUrl);

		// The web app's switch sends the shown entry with `enabled` flipped.
		await update(ws, { patch: { textGenerators: { local: { ...shown.textGenerators.local, enabled: false } }, mcpServers: { docs: { ...shown.mcpServers.docs, enabled: false } } } }, "switched off as shown");
		file1 = await saved(file);
		expect(file1.textGenerators.local).toEqual({ ...generator, enabled: false });
		expect(file1.mcpServers.docs).toEqual({ ...server, enabled: false });
	});
}, 60_000);
