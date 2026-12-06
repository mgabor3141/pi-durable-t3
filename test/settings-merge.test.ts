// T3 0.1.14's settings patch (`applyServerSettingsPatch`, `packages/shared/src/serverSettings.ts`) and write
// (`apps/server/src/serverSettings.ts`), key by key where they differ from a plain deep merge: what the web app's
// Settings pages send, saved and read back as T3 saves it.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Duration, Schema } from "effect";
import { ClientServerSettingsPatch } from "@t3tools/contracts";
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
});
