// T3's settings-file cases (apps/server/src/serverSettings.test.ts), ported to the store that answers
// `server.updateSettings`: a nested patch keeps its siblings, an edit made to the file while the host runs is the merge
// base for the next save, a file that no longer parses is refused and left as it is, and a symlinked settings file stays
// a link.
import { mkdir, readFile, readlink, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_SERVER_SETTINGS, globalIdleCompaction, readsIdleCompactionModes, type ServerSettingsPatch } from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { ServerSettingsStore, SETTINGS_FILE, SettingsReadError } from "../src/settings.ts";
import { tempRoot } from "./temp-root.ts";

const stored = async (dir: string) => JSON.parse(await readFile(join(dir, SETTINGS_FILE), "utf8")) as Record<string, Record<string, unknown>>;

describe("the settings file, as T3 treats it", () => {
	it("deep merges nested settings updates without dropping siblings", async () => {
		const dir = await tempRoot();
		const store = ServerSettingsStore.open(dir);
		store.update({ observability: { otlpTracesUrl: "http://localhost:4318/v1/traces" } } as never);
		const next = store.update({ observability: { otlpMetricsUrl: "http://localhost:4318/v1/metrics" } } as never);
		expect(next.observability.otlpTracesUrl).toBe("http://localhost:4318/v1/traces");
		expect(next.observability.otlpMetricsUrl).toBe("http://localhost:4318/v1/metrics");
	});

	it("keeps an external settings edit made while the host runs", async () => {
		const dir = await tempRoot();
		const store = ServerSettingsStore.open(dir);
		store.current();
		await writeFile(join(dir, SETTINGS_FILE), `{ "responseStreamingMode": "turn" }`);
		store.update({ observability: { otlpTracesUrl: "http://localhost:4318/v1/traces" } } as never);
		const saved = await stored(dir);
		expect(saved["responseStreamingMode"]).toBe("turn");
		expect(saved["observability"]?.["otlpTracesUrl"]).toBe("http://localhost:4318/v1/traces");
		expect(store.current().responseStreamingMode).toBe("turn");
	});

	it("refuses to save over a settings file it cannot parse", async () => {
		const dir = await tempRoot();
		const store = ServerSettingsStore.open(dir);
		const raw = `{ "responseStreamingMode": "turn", `;
		await writeFile(join(dir, SETTINGS_FILE), raw);
		expect(() => store.update({ observability: { otlpTracesUrl: "http://localhost:4318/v1/traces" } } as never)).toThrow(SettingsReadError);
		expect(await readFile(join(dir, SETTINGS_FILE), "utf8")).toBe(raw);
	});

	it("saves through a symlinked settings file without replacing the link", async () => {
		const dir = await tempRoot();
		const dotfiles = join(dir, "dotfiles");
		await mkdir(dotfiles);
		const target = join(dotfiles, "settings.json");
		await writeFile(target, `{ "responseStreamingMode": "turn" }`);
		await symlink(target, join(dir, SETTINGS_FILE));
		const store = ServerSettingsStore.open(dir);
		store.update({ responseStreamingMode: "paragraph" } as never);
		expect(await readlink(join(dir, SETTINGS_FILE))).toBe(target);
		// The file is sparse ("paragraph" is the default), so read it back as the next boot does.
		expect(ServerSettingsStore.open(dotfiles.replace(/dotfiles$/, "")).current().responseStreamingMode).toBe("paragraph");
		expect(await readFile(target, "utf8")).not.toContain('"turn"');
	});

	// T3's patch contract (`packages/contracts/src/settings.ts:1944`): "Replaces each project's override set; null removes
	// it." (`packages/shared/src/serverSettings.ts` `mergeProjectSettingsOverridesPatch`). T3's web app writes a project's
	// entry whole, and null once its last key is reset.
	it("a project's override set is replaced whole: a key left out is reset", async () => {
		const dir = await tempRoot();
		const store = ServerSettingsStore.open(dir);
		const model = { instanceId: "pi", model: "anthropic/one" };
		store.update({ projectSettingsOverrides: { p1: { sidebarAutoSettleAfterDays: 30, defaultModelSelection: model } } } as never);
		const next = store.update({ projectSettingsOverrides: { p1: { defaultModelSelection: model } } } as never);
		expect(next.projectSettingsOverrides).toEqual({ p1: { defaultModelSelection: model } });
		expect(ServerSettingsStore.open(dir).current().projectSettingsOverrides).toEqual({ p1: { defaultModelSelection: model } });
	});

	it("a project's override set patched to null is removed", async () => {
		const store = ServerSettingsStore.open(await tempRoot());
		store.update({ projectSettingsOverrides: { p1: { sidebarAutoSettleAfterDays: 30 }, p2: { sidebarAutoSettleAfterDays: 7 } } } as never);
		const next = store.update({ projectSettingsOverrides: { p1: null } } as never);
		expect(next.projectSettingsOverrides).toEqual({ p2: { sidebarAutoSettleAfterDays: 7 } });
		expect(store.update({ projectSettingsOverrides: { p2: null } } as never).projectSettingsOverrides, "the last one too").toEqual({});
	});

	// T3 applies a patch by the same function whether or not a provider-instance change comes with it
	// (`applyServerSettingsPatch`); T3's own clients send no such pair today.
	it("the patch's rules hold when a provider-instance change comes with it", async () => {
		const store = ServerSettingsStore.open(await tempRoot());
		const mutation = { operation: "upsert", instanceId: "pi", instance: { driver: "pi", displayName: "pi", enabled: true } } as never;
		store.update({ projectSettingsOverrides: { p1: { sidebarAutoSettleAfterDays: 30, defaultAutoPull: true } } } as never);
		expect(store.updateProviderInstance(mutation, { projectSettingsOverrides: { p1: { defaultAutoPull: true } } } as never).projectSettingsOverrides, "a key left out is reset").toEqual({ p1: { defaultAutoPull: true } });
		expect(store.updateProviderInstance(mutation, { projectSettingsOverrides: { p1: null } } as never).projectSettingsOverrides, "null removes the entry").toEqual({});
		const patch: ServerSettingsPatch = { compactIdleThreads: true };
		const applied = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, patch);
		const next = store.updateProviderInstance(mutation, patch);
		expect([next.idleCompaction, next.compactIdleThreads], "a patch of either idle-compaction field sets both").toEqual([applied.idleCompaction, applied.compactIdleThreads]);
	});

	// T3 gives the settings `idleCompaction` on every load (`apps/server/src/serverSettings.ts:864-867`: "The defaults
	// gain the field too, which tells clients this server reads modes."), and its Settings offers "Never" only for a
	// server whose settings read modes (`readsIdleCompactionModes`). A patch of either field sets both
	// (`packages/shared/src/serverSettings.ts` `patchedIdleCompaction`, then `withIdleCompaction`).
	it("a fresh host's settings carry idleCompaction, so T3's Settings can offer Never", async () => {
		const settings = ServerSettingsStore.open(await tempRoot()).current();
		expect(readsIdleCompactionModes(settings)).toBe(true);
		expect(settings.idleCompaction).toBe("onReturn");
		expect(settings.compactIdleThreads).toBe(false);
	});

	it("a patch of idleCompaction sets the older compactIdleThreads switch with it", async () => {
		const store = ServerSettingsStore.open(await tempRoot());
		const patch: ServerSettingsPatch = { idleCompaction: "beforeCacheExpires" };
		const next = store.update(patch);
		expect(next.compactIdleThreads).toBe(applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, patch).compactIdleThreads);
		expect(next.compactIdleThreads).toBe(true);
		expect(store.update({ idleCompaction: "off" }).compactIdleThreads).toBe(false);
	});

	it("an older client's compactIdleThreads patch sets idleCompaction: off keeps Never, true is before the cache expires", async () => {
		const store = ServerSettingsStore.open(await tempRoot());
		store.update({ idleCompaction: "beforeCacheExpires" });
		const t3 = applyServerSettingsPatch(applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, { idleCompaction: "beforeCacheExpires" }), { compactIdleThreads: false });
		const off = store.update({ compactIdleThreads: false });
		expect(globalIdleCompaction(off)).toBe("onReturn");
		expect(off.idleCompaction).toBe(t3.idleCompaction);
		store.update({ idleCompaction: "off" });
		expect(store.update({ compactIdleThreads: false }).idleCompaction).toBe("off");
		expect(store.update({ compactIdleThreads: true }).idleCompaction).toBe("beforeCacheExpires");
	});
});
