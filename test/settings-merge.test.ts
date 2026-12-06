// T3 0.1.14's settings patch (`applyServerSettingsPatch`, `packages/shared/src/serverSettings.ts`) and write
// (`apps/server/src/serverSettings.ts`), key by key where they differ from a plain deep merge: what the web app's
// Settings pages send, saved and read back as T3 saves it.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Duration, Schema } from "effect";
import { ClientServerSettingsPatch, DEFAULT_SERVER_SETTINGS, ServerSettings } from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { ServerSettingsStore, SETTINGS_FILE } from "../src/settings.ts";
import { tempRoot } from "./temp-root.ts";

const stored = async (dir: string) => JSON.parse(await readFile(join(dir, SETTINGS_FILE), "utf8")) as Record<string, Record<string, unknown>>;
/** A patch as the RPC layer hands it over: decoded from the wire. */
const wire = (patch: unknown) => Schema.decodeUnknownSync(Schema.toCodecJson(ClientServerSettingsPatch))(patch);

describe("T3's settings patch, key by key", () => {
	// T3 strips the defaults and then encodes (`encodeServerSettingsJson(stripped)`): a Duration is written as its
	// milliseconds. Settings → Background activity → Advanced sends its intervals as Durations.
	it("a background-activity interval is saved as its milliseconds and read back", async () => {
		const dir = await tempRoot();
		const store = ServerSettingsStore.open(dir);
		const next = store.update(wire({ backgroundActivity: { schemaVersion: 1, profile: "custom", baseProfile: "balanced", overrides: { automaticGitFetchInterval: 60_000 } } }));
		expect(Duration.toMillis(next.backgroundActivity.overrides.automaticGitFetchInterval!)).toBe(60_000);
		expect((await stored(dir)).backgroundActivity).toEqual({ schemaVersion: 1, profile: "custom", baseProfile: "balanced", overrides: { automaticGitFetchInterval: 60_000 } });
		expect(Duration.toMillis(ServerSettingsStore.open(dir).current().backgroundActivity.overrides.automaticGitFetchInterval!)).toBe(60_000);
	});

	// T3 sets these from the patch whole (`...(patch.defaultModelSelection !== undefined ? { defaultModelSelection:
	// patch.defaultModelSelection } : {})` and the like). The web app's model pickers send another model without options
	// (`pickModelSelection`: "re-picking the current model keeps its options, another model starts without any").
	it("a model selection is replaced whole: another model does not keep the options of the one before", async () => {
		const keys = ["defaultModelSelection", "fallbackModelSelection", "speechPostProcessingModelSelection", "sourceControlWriterModelSelection", "reviewGuideModelSelection"] as const;
		for (const key of keys) {
			const store = ServerSettingsStore.open(await tempRoot());
			const first = wire({ [key]: { instanceId: "pi", model: "anthropic/one", options: [{ id: "thinking", value: "high" }] } });
			const second = wire({ [key]: { instanceId: "pi", model: "anthropic/two" } });
			store.update(first);
			const t3 = applyServerSettingsPatch(applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS as ServerSettings, first), second);
			expect(store.update(second)[key], key).toEqual({ instanceId: "pi", model: "anthropic/two" });
			expect(store.current()[key], key).toEqual(t3[key]);
		}
	});

	// T3's patch of the text generation model (`applyServerSettingsPatch`'s `selectionPatch`): another model starts with
	// the options the patch gives, options alone are merged by id, and an empty list clears them. The host reads its
	// thinking level for titles (`T3Attachment.textGenerationModel()`).
	it("the text generation model: another model drops the old options, options alone merge by id, none clear them", async () => {
		const store = ServerSettingsStore.open(await tempRoot());
		let t3 = DEFAULT_SERVER_SETTINGS as ServerSettings;
		const steps = [
			[{ instanceId: "pi", model: "anthropic/one", options: [{ id: "thinking", value: "high" }] }, { instanceId: "pi", model: "anthropic/one", options: [{ id: "thinking", value: "high" }] }],
			[{ instanceId: "pi", model: "anthropic/two" }, { instanceId: "pi", model: "anthropic/two" }],
			[{ options: [{ id: "thinking", value: "low" }] }, { instanceId: "pi", model: "anthropic/two", options: [{ id: "thinking", value: "low" }] }],
			[{ options: [{ id: "fast", value: true }] }, { instanceId: "pi", model: "anthropic/two", options: [{ id: "thinking", value: "low" }, { id: "fast", value: true }] }],
			[{ options: [] }, { instanceId: "pi", model: "anthropic/two" }],
		] as const;
		for (const [selection, expected] of steps) {
			const patch = wire({ textGenerationModelSelection: selection });
			t3 = applyServerSettingsPatch(t3, patch);
			expect(store.update(patch).textGenerationModelSelection, JSON.stringify(selection)).toEqual(expected);
			expect(store.current().textGenerationModelSelection).toEqual(t3.textGenerationModelSelection);
		}
	});

	// T3 merges these maps entry by entry (`mergeSettingsEntries`: an entry is replaced whole, `null` removes it). The
	// Usage page writes a model's price or mapping to every environment, and `null` to remove one; Settings → Usage
	// removes a limit source with `null`.
	it("usage prices, model mappings and limit sources: an entry is replaced whole, and null removes it", async () => {
		const store = ServerSettingsStore.open(await tempRoot());
		let t3 = DEFAULT_SERVER_SETTINGS as ServerSettings;
		const steps = [
			{ usagePriceOverrides: { "pi/one": { inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 2, cacheReadCostPerMillionTokens: 0.1 } }, usageModelAliases: { "pi/one": "anthropic/one", "pi/two": "anthropic/two" }, usageLimitSources: { proxy: { kind: "cliproxy", url: "http://127.0.0.1:5649" } } },
			{ usagePriceOverrides: { "pi/one": { inputCostPerMillionTokens: 3, outputCostPerMillionTokens: 4 } }, usageModelAliases: { "pi/one": null } },
			{ usagePriceOverrides: { "pi/one": null }, usageLimitSources: { proxy: null } },
		];
		for (const step of steps) {
			const patch = wire(step);
			t3 = applyServerSettingsPatch(t3, patch);
			const next = store.update(patch);
			expect([next.usagePriceOverrides, next.usageModelAliases, next.usageLimitSources], JSON.stringify(step)).toEqual([t3.usagePriceOverrides, t3.usageModelAliases, t3.usageLimitSources]);
		}
		expect([store.current().usagePriceOverrides, store.current().usageModelAliases, store.current().usageLimitSources]).toEqual([{}, { "pi/two": "anthropic/two" }, {}]);
	});

	// T3's background activity (`applyServerSettingsPatch`): the patch's overrides replace the stored ones, the result is
	// normalized (`normalizeBackgroundActivitySettings`), and the resolved intervals and profile are kept beside it. The
	// web app's Background activity page sends `backgroundActivity` whole; an older client sends the interval fields.
	it("background activity: an interval changed twice, a preset after custom, and an older client's interval", async () => {
		const dir = await tempRoot();
		const store = ServerSettingsStore.open(dir);
		let t3 = DEFAULT_SERVER_SETTINGS as ServerSettings;
		const steps = [
			{ backgroundActivity: { schemaVersion: 1, profile: "custom", baseProfile: "balanced", overrides: { automaticGitFetchInterval: 60_000, pauseWhenOnBattery: false } } },
			{ backgroundActivity: { schemaVersion: 1, profile: "custom", baseProfile: "balanced", overrides: { automaticGitFetchInterval: 120_000 } } },
			{ backgroundActivity: { schemaVersion: 1, profile: "battery-saver", overrides: {} } },
			{ providerHealthRefreshInterval: 900_000 },
		];
		const view = (settings: ServerSettings) => JSON.stringify(Schema.encodeSync(Schema.toCodecJson(ServerSettings))(settings), ["backgroundActivity", "schemaVersion", "profile", "baseProfile", "overrides", "automaticGitFetchInterval", "providerHealthRefreshInterval", "pauseWhenOnBattery", "backgroundActivityProfile"]);
		for (const step of steps) {
			const patch = wire(step);
			t3 = applyServerSettingsPatch(t3, patch);
			expect(view(store.update(patch)), JSON.stringify(step)).toBe(view(t3));
		}
		expect(view(ServerSettingsStore.open(dir).current())).toBe(view(t3));
	});

	// T3: `...(patch.providerInstances !== undefined ? { providerInstances: patch.providerInstances } : {})`. T3's web
	// app changes an instance with `providerInstanceMutation`; a client that patches the map sends it whole.
	it("a patched provider-instance map replaces the stored one: an instance left out is removed", async () => {
		const store = ServerSettingsStore.open(await tempRoot());
		const pi = { driver: "pi", displayName: "pi", enabled: true };
		const first = wire({ providerInstances: { pi, codex: { driver: "codex", enabled: true, config: { binaryPath: "/usr/bin/codex" } } } });
		const second = wire({ providerInstances: { pi, codex: { driver: "codex", enabled: false } } });
		const third = wire({ providerInstances: { pi } });
		let t3 = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS as ServerSettings, first);
		expect(store.update(first).providerInstances).toEqual(t3.providerInstances);
		t3 = applyServerSettingsPatch(t3, second);
		expect(store.update(second).providerInstances, "an instance is replaced whole").toEqual(t3.providerInstances);
		t3 = applyServerSettingsPatch(t3, third);
		expect(store.update(third).providerInstances, "one left out is removed").toEqual(t3.providerInstances);
		expect(t3.providerInstances).toEqual({ pi });
	});

	// T3 patches `sourceControlHosts` host kind by host kind: a field replaces the saved one, a token map is merged by
	// trimmed, lowercased host, and an empty one clears them. Settings → Source control sends `hosts` (the account
	// choices) and `tokens` this way.
	it("source control hosts: a field replaces the saved one, tokens merge by host, an empty map clears them", async () => {
		const store = ServerSettingsStore.open(await tempRoot());
		let t3 = DEFAULT_SERVER_SETTINGS as ServerSettings;
		const steps = [
			{ github: { hosts: { "github.com": { account: "one" } }, tokens: { " GitHub.com ": "token-1" } } },
			{ github: { hosts: { "github.com": {} }, tokens: { "ghe.example.com": "token-2" } } },
			{ github: { tokens: {} } },
		];
		for (const step of steps) {
			const patch = wire({ sourceControlHosts: step });
			t3 = applyServerSettingsPatch(t3, patch);
			expect(store.update(patch).sourceControlHosts, JSON.stringify(step)).toEqual(t3.sourceControlHosts);
		}
		expect(store.current().sourceControlHosts).toEqual({ github: { hosts: { "github.com": {} }, tokens: {} } });
	});

	// T3 completes a custom worktree cleanup from the stored rules, else from the machine's storage cleanup
	// (`applyServerSettingsPatch`'s `worktreeCleanupPatch`); the patch's contract takes partial rules.
	it("worktree cleanup: partial custom rules are completed from the stored ones and the storage cleanup", async () => {
		const store = ServerSettingsStore.open(await tempRoot());
		let t3 = DEFAULT_SERVER_SETTINGS as ServerSettings;
		const steps = [{ storageCleanup: { worktreeAfterDays: 9 } }, { worktreeCleanup: { mode: "custom", rules: { worktreeOnMerge: false } } }, { worktreeCleanup: { mode: "custom", rules: { worktreeAfterDays: 3 } } }, { worktreeCleanup: { mode: "off" } }];
		for (const step of steps) {
			const patch = wire(step);
			t3 = applyServerSettingsPatch(t3, patch);
			expect(store.update(patch).worktreeCleanup, JSON.stringify(step)).toEqual(t3.worktreeCleanup);
		}
		expect(store.current().worktreeCleanup).toEqual({ mode: "off" });
	});
});
