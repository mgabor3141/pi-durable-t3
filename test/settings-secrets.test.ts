// A value saved in the settings as sensitive is sent to clients blanked, as T3 sends it (`redactServerSettingsForClient`,
// `apps/server/src/serverSettings.ts`), and a client that writes back what it was shown keeps what is stored, as T3 keeps it
// (sec-bridge finding 5). Before, every paired client, a read-only one included, was sent the values as typed.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { attachT3, mintPairingCode } from "../src/bridge.ts";
import { SETTINGS_FILE } from "../src/settings.ts";
import { AuthStore } from "../src/t3/auth.ts";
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

// Every kind of secret T3 redacts, for a read-only client too, and the write-backs the web app makes: a project's MCP
// server, a provider instance's config secret (OpenCode's `serverPassword`), the usage-limit, speech and Expo fields. A
// secret written back as shown to another address is cleared (T3's `withoutRedirectedSecrets`). From the review's probe.
it("every secret kind is redacted for a read-only client too; written back it is kept, and sent to another address cleared", async () => {
	const seed = {
		providerInstances: {
			oc: { driver: "opencode", config: { serverUrl: "http://a.example:4096", serverPassword: "oc-pass" }, environment: [{ name: "K", value: "env-secret", sensitive: true }] },
		},
		mcpServers: { envsrv: { enabled: false, transport: { type: "stdio", command: "x", args: [], env: [{ name: "T", value: "env-mcp-secret", sensitive: true }] } } },
		projectSettingsOverrides: {
			p: { mcpServers: { docs: { enabled: true, transport: { type: "http", url: "https://mcp.example/mcp", headers: [{ name: "Authorization", value: "proj-header-secret", sensitive: true }], oauth: { clientId: "cid", clientSecret: { value: "proj-oauth-secret", sensitive: true } } } } } },
		},
		sourceControlHosts: { github: { tokens: { "github.com": "ghp_tok" }, signIns: { "github.com": "signin-blob" } }, bitbucket: { apiToken: "bb-api", email: "a@b.c" } },
		usageLimitSources: { u1: { kind: "http", url: "https://usage.example/", managementKey: "uls-key", enabled: true } },
		cloudSpeechCredentials: { openai: "speech-key", xai: "", openrouter: "" },
		easDeviceHosts: [{ kind: "eas", id: "h1", label: "Expo", accessToken: "eas-tok" }],
	};
	const secrets = ["oc-pass", "env-secret", "env-mcp-secret", "proj-header-secret", "proj-oauth-secret", "ghp_tok", "signin-blob", "bb-api", "uls-key", "speech-key", "eas-tok"];
	await withHost(5786, seed, async ({ ws, file }) => {
		const stateDir = join(file, "..");
		const readOnly = await connectWs(5786, await pair(5786, new AuthStore(stateDir, { tokenTtlSeconds: 3600 }).createPairingLink({ scopes: ["orchestration:read"] }).credential));
		try {
			const streamId = await readOnly.open("subscribeServerConfig", {});
			const readOnlyShown = await configSettings(readOnly);
			const shown = await configSettings(ws);
			expect(readOnlyShown, "a read-only client is shown what a full one is").toEqual(shown);
			expect(shown.providerInstances.oc.config.serverPassword).toBe(REDACTED);
			expect(shown.providerInstances.oc.environment).toEqual([{ name: "K", value: "", sensitive: true, valueRedacted: true }]);
			expect(shown.projectSettingsOverrides.p.mcpServers.docs.transport.headers).toEqual([{ name: "Authorization", value: "", sensitive: true, valueRedacted: true }]);
			expect(shown.projectSettingsOverrides.p.mcpServers.docs.transport.oauth.clientSecret).toEqual({ value: "", sensitive: true, valueRedacted: true });
			expect(shown.sourceControlHosts.github).toMatchObject({ tokens: { "github.com": REDACTED }, signIns: { "github.com": REDACTED } });
			expect(shown.sourceControlHosts.bitbucket).toMatchObject({ apiToken: REDACTED, email: "a@b.c" });
			expect(shown.usageLimitSources.u1.managementKey).toBe(REDACTED);
			expect(shown.cloudSpeechCredentials).toMatchObject({ openai: REDACTED, xai: "" });
			expect(shown.easDeviceHosts[0].accessToken).toBe(REDACTED);

			// Written back as shown, everywhere the web app writes: the file keeps every value.
			await update(ws, { patch: { projectSettingsOverrides: shown.projectSettingsOverrides, mcpServers: shown.mcpServers, sourceControlHosts: shown.sourceControlHosts, usageLimitSources: shown.usageLimitSources, cloudSpeechCredentials: shown.cloudSpeechCredentials, easDeviceHosts: shown.easDeviceHosts } }, "written back as shown");
			await update(ws, { patch: {}, providerInstanceMutation: { operation: "upsert", instanceId: "oc", instance: shown.providerInstances.oc } }, "the instance written back as shown");
			let stored = await saved(file);
			expect(stored.providerInstances.oc).toMatchObject(seed.providerInstances.oc);
			expect(stored.mcpServers.envsrv).toEqual(seed.mcpServers.envsrv);
			expect(stored.projectSettingsOverrides.p.mcpServers.docs).toEqual(seed.projectSettingsOverrides.p.mcpServers.docs);
			expect(stored.sourceControlHosts.github).toMatchObject(seed.sourceControlHosts.github);
			expect(stored.sourceControlHosts.bitbucket).toMatchObject(seed.sourceControlHosts.bitbucket);
			expect(stored.usageLimitSources.u1.managementKey).toBe("uls-key");
			expect(stored.cloudSpeechCredentials.openai).toBe("speech-key");
			expect(stored.easDeviceHosts[0].accessToken).toBe("eas-tok");

			// A secret written back as shown with another address is not sent there: cleared.
			await update(ws, { patch: {}, providerInstanceMutation: { operation: "upsert", instanceId: "oc", instance: { ...shown.providerInstances.oc, config: { ...shown.providerInstances.oc.config, serverUrl: "http://other.example:4096" } } } }, "the instance's address changed");
			await update(ws, { patch: { usageLimitSources: { u1: { ...shown.usageLimitSources.u1, url: "https://other.example/" } } } }, "the usage source's address changed");
			stored = await saved(file);
			expect(stored.providerInstances.oc.config).toEqual({ serverUrl: "http://other.example:4096", serverPassword: "" });
			expect(stored.usageLimitSources.u1).toMatchObject({ url: "https://other.example/", managementKey: "" });

			for (let i = 0; i < 60 && streamed(readOnly.chunks(streamId)).length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 50));
			expect(streamed(readOnly.chunks(streamId)).length, "the read-only client's stream followed the writes").toBeGreaterThan(0);
			const frames = JSON.stringify(ws.frames()) + JSON.stringify(readOnly.frames());
			expect(secrets.filter((secret) => frames.includes(secret)), "no frame to either client carries a secret").toEqual([]);
		} finally {
			readOnly.close();
		}
	});
}, 60_000);
