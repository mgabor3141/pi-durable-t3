// T3's server settings, stored as T3's server stores them (the replication is design.md's rule and state.md). The
// store answers what the client wrote, except `HOST_PROVIDER_FACTS`, which answer the provider instances a fresh
// document leaves silent. The few settings the host acts on are read where they are used (capabilities.md, Settings).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Equal, Schema } from "effect";
import { type BackgroundActivitySettings, DEFAULT_SERVER_SETTINGS, defaultInstanceIdForDriver, type ModelSelection, globalIdleCompaction, type IdleCompactionMode, ProjectSettingsOverrides, ProviderDriverKind, ServerSettings, withIdleCompaction, type ProviderInstanceConfig, type ProviderInstanceMutation, type ServerSettingsPatch } from "@t3tools/contracts";
import { getBackgroundActivityBaseProfile, normalizeBackgroundActivitySettings, normalizeServerBackgroundActivitySettings, resolveBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import { createModelSelection } from "@t3tools/shared/model";
import { fail } from "./config.ts";
import { writeJsonAtomic } from "./t3/json-store.ts";
import { messageOf } from "./host-errors.ts";
import { withStoredSecrets } from "./settings-secrets.ts";

/** T3's server settings document, in the state dir: prefixed, as the one file there in T3's format rather than ours. */
export const SETTINGS_FILE = "t3-settings.json";

/** This host serves one provider: pi. Where the file is silent on `providerInstances`, it is answered with these
 * entries — the instance answers emptiness, not damage (design.md, Invariants; state.md). A document that names a
 * key owns it, so a UI toggle wins. pi is answered enabled (T3 defaults it off, and the pane would show it Disabled);
 * codex and claudeAgent are answered DISABLED: T3 defaults an unconfigured built-in instance of those drivers to
 * ENABLED (`isUnconfiguredDefaultInstanceEnabled`), so on this host — which runs neither — the UI would probe them
 * "Checking…" forever. Naming them disabled is the host's answer to that default. */
const HOST_PROVIDER_FACTS: Record<string, ProviderInstanceConfig> = {
	pi: { driver: ProviderDriverKind.make("pi"), displayName: "pi", enabled: true },
	codex: { driver: ProviderDriverKind.make("codex"), enabled: false },
	claudeAgent: { driver: ProviderDriverKind.make("claudeAgent"), enabled: false },
};

/** T3's persisted defaults — what a write is compared against (T3's `stripDefaultServerSettings`). */
const PERSISTED_DEFAULTS = DEFAULT_SERVER_SETTINGS as unknown as Record<string, unknown>;

/** Values under these keys are compared whole, never field by field (T3's `ATOMIC_SETTINGS_KEYS`), and as T3's, the keys
 * whose default is `null`: "Empty by default, these hold one whole value". */
const ATOMIC_KEYS = new Set(["backgroundActivity", "automaticGitFetchInterval", "providerHealthRefreshInterval", "sourceControlWriterModelSelection", "reviewGuideModelSelection", "textGenerationModelSelection", "fallbackModelSelection", "pullRequestMergeMethod", ...Object.entries(PERSISTED_DEFAULTS).flatMap(([key, value]) => (value === null ? [key] : []))]);

const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The shapes the model-preference ops fold: T3's `{provider, model}` favorite and per-provider visibility/order.
 * Structural, on purpose: the stored document and the contract patch are decoded/branded records, and their values
 * enter the typed fold at the boundary casts below. */
type Favorite = { readonly provider: string; readonly model: string };
type ProviderPreferences = { readonly [provider: string]: { readonly hiddenModels: readonly string[]; readonly modelOrder: readonly string[] } };

/** The shapes the model-preference ops fold (T3's `applyServerSettingsPatch`, `packages/shared/src/serverSettings.ts`).
 * `favorites` / `providerModelPreferences` REPLACE (a clear is authoritative); `migrateModelPreferences` applies only
 * while the key is still unset; the `set*` ops fold entry by entry into the CURRENT document — the bridge applies
 * every patch synchronously against the committed document, its serialization of these writes. The star/hide/reorder
 * of the model picker; the older per-project maps stay unreplicated (capabilities.md, Settings row). */
function applyModelPreferences(current: Record<string, unknown>, patch: ServerSettingsPatch): { favorites: readonly Favorite[] | null; providerModelPreferences: ProviderPreferences | null } {
	// The boundary: the decoded document and the contract's branded patch enter the structural fold here.
	const currentFavorites = (current.favorites ?? null) as readonly Favorite[] | null;
	const currentPreferences = (current.providerModelPreferences ?? null) as ProviderPreferences | null;

	let favorites: readonly Favorite[] | null = patch.favorites ?? currentFavorites ?? patch.migrateModelPreferences?.favorites ?? null;
	if (patch.setModelFavorites !== undefined) {
		let list: Favorite[] = [...(favorites ?? [])];
		for (const change of patch.setModelFavorites) {
			const listed = list.some((favorite) => favorite.provider === change.provider && favorite.model === change.model);
			if (change.favorite && !listed) list = [...list, { provider: change.provider, model: change.model }];
			else if (!change.favorite && listed) list = list.filter((favorite) => favorite.provider !== change.provider || favorite.model !== change.model);
		}
		favorites = list;
	}

	const patchPreferences = patch.providerModelPreferences as ProviderPreferences | undefined;
	const migratePreferences = patch.migrateModelPreferences?.providerModelPreferences as ProviderPreferences | undefined;
	let preferences: ProviderPreferences | null = patchPreferences ?? currentPreferences ?? migratePreferences ?? null;
	for (const change of patch.setModelsHidden ?? []) {
		const entry = preferences?.[change.provider] ?? { hiddenModels: [], modelOrder: [] };
		const hiddenModels = entry.hiddenModels.filter((model) => model !== change.model);
		if (change.hidden) hiddenModels.push(change.model);
		preferences = { ...preferences, [change.provider]: { ...entry, hiddenModels } };
	}
	if (patch.setProviderModelOrder !== undefined) {
		const { provider, modelOrder } = patch.setProviderModelOrder;
		const entry = preferences?.[provider] ?? { hiddenModels: [], modelOrder: [] };
		preferences = { ...preferences, [provider]: { ...entry, modelOrder: [...modelOrder] } };
	}
	return { favorites, providerModelPreferences: preferences };
}

/** The patch keys the model-preference fold consumes per key: never deep-merged into the document (they read the
 * CURRENT lists, not the file), stripped from the merge input symmetrically. */
const MODEL_PREF_KEYS = ["setModelFavorites", "setModelsHidden", "setProviderModelOrder", "favorites", "providerModelPreferences", "migrateModelPreferences"] as const;

/** T3's `shouldReplaceTextGenerationModelSelection` (`packages/shared/src/serverSettings.ts`, not exported). */
function shouldReplaceTextGenerationModelSelection(patch: ServerSettingsPatch["textGenerationModelSelection"] | undefined): boolean {
	return Boolean(patch && (patch.instanceId !== undefined || patch.model !== undefined));
}

/** T3's `mergeModelSelectionOptionsById` (`packages/shared/src/serverSettings.ts`, not exported). */
function mergeModelSelectionOptionsById(input: {
	current: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }> | undefined;
	patch: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }> | undefined;
}): Array<{ id: string; value: string | boolean }> | undefined {
	if (input.patch === undefined) {
		return input.current ? [...input.current] : undefined;
	}
	if (input.patch.length === 0) {
		return undefined;
	}

	const merged = new Map((input.current ?? []).map((selection) => [selection.id, selection.value]));
	for (const selection of input.patch) {
		merged.set(selection.id, selection.value);
	}
	return [...merged.entries()].map(([id, value]) => ({ id, value }));
}

/** T3's `byHost` (not exported): "Secret persistence keys tokens by trimmed, lowercased host, so merge on the same key." */
const byHost = (tokens: unknown) => Object.fromEntries(Object.entries(isPlainObject(tokens) ? tokens : {}).map(([host, token]) => [host.trim().toLowerCase(), token]));

/** The maps besides `mcpServers` that T3's `applyServerSettingsPatch` merges with `mergeSettingsEntries`. */
const ENTRY_KEYS = ["usageLimitSources", "textGenerators", "secretProviders", "usagePriceOverrides", "usageModelAliases"] as const;

/** The keys T3's `applyServerSettingsPatch` sets from the patch as they are, past `deepMerge`. */
const WHOLE_VALUE_KEYS = ["providerInstances", "defaultModelSelection", "fallbackModelSelection", "speechPostProcessingModelSelection", "defaultProjectScripts", "disabledSkills", "sourceControlWriterModelSelection", "reviewGuideModelSelection"] as const;

const knownProjectOverrideKeys = new Set(Object.keys(ProjectSettingsOverrides.fields));

function pickOverrideKeys(entry: ProjectSettingsOverrides | undefined, known: boolean) {
	return Object.fromEntries(Object.entries<unknown>(entry ?? {}).filter(([key]) => knownProjectOverrideKeys.has(key) === known));
}

/** T3's `mergeProjectSettingsOverridesPatch` (`packages/shared/src/serverSettings.ts`, not exported): each project's
 * override set is replaced whole and `null` removes it ("Replaces each project's override set; null removes it.");
 * keys a newer T3 stored and an entry without `providerInstances` keep what is stored. */
function mergeProjectSettingsOverridesPatch(
	current: Readonly<Record<string, ProjectSettingsOverrides>>,
	patch: Readonly<Record<string, ProjectSettingsOverrides | null>>,
): Record<string, ProjectSettingsOverrides> {
	const next = new Map(Object.entries(current));
	for (const [projectId, entry] of Object.entries(patch)) {
		if (entry === null) {
			next.delete(projectId);
			continue;
		}
		const storedProviderInstances = current[projectId]?.providerInstances;
		next.set(projectId, {
			...pickOverrideKeys(current[projectId], false),
			...pickOverrideKeys(entry, true),
			...(Object.hasOwn(entry, "providerInstances") || storedProviderInstances === undefined ? {} : { providerInstances: storedProviderInstances }),
		});
	}
	return Object.fromEntries(next);
}

/** T3's `mergeSettingsEntries` (`packages/shared/src/serverSettings.ts`, not exported): each entry is replaced whole and
 * `null` removes it. */
function mergeSettingsEntries<Value>(current: Readonly<Record<string, Value>>, patch: Readonly<Record<string, Value | null>>): Record<string, Value> {
	const next = new Map(Object.entries(current));
	for (const [id, config] of Object.entries(patch)) {
		if (config === null) {
			next.delete(id);
		} else {
			next.set(id, config);
		}
	}
	return Object.fromEntries(next);
}

/** T3's patch rule (`packages/shared/src/Struct.ts`): recursive plain-object merge; `undefined` keys are skipped,
 * arrays and non-objects (including `null`) replace. */
function deepMerge(current: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
	const next: Record<string, unknown> = { ...current };
	for (const [key, value] of Object.entries(patch)) {
		if (value === undefined) continue;
		const existing = next[key];
		next[key] = isPlainObject(existing) && isPlainObject(value) ? deepMerge(existing, value) : value;
	}
	return next;
}

/** T3's `stripDefaultServerSettings`: a value equal to its default is not written, an object whose keys all strip
 * disappears, arrays and atomic keys are compared as a whole. */
function stripDefaults(current: unknown, defaults: unknown): unknown | undefined {
	if (Array.isArray(current) || Array.isArray(defaults)) return Equal.equals(current, defaults) ? undefined : current;
	if (isPlainObject(current) && isPlainObject(defaults)) {
		const next: Record<string, unknown> = {};
		for (const key of Object.keys(current)) {
			if (ATOMIC_KEYS.has(key)) {
				if (!Equal.equals(current[key], defaults[key])) next[key] = current[key];
				continue;
			}
			const stripped = stripDefaults(current[key], defaults[key]);
			if (stripped !== undefined) next[key] = stripped;
		}
		return Object.keys(next).length > 0 ? next : undefined;
	}
	return Object.is(current, defaults) ? undefined : current;
}

/** The document to write: T3's default-stripping. `clientWroteInstances` keeps a client-mutated instance map whole, so
 * a deleted instance stays deleted. */
function persisted(merged: Record<string, unknown>, clientWroteInstances: boolean): Record<string, unknown> {
	const sparse = (stripDefaults(merged, PERSISTED_DEFAULTS) ?? {}) as Record<string, unknown>;
	if (clientWroteInstances) sparse.providerInstances = merged.providerInstances ?? {};
	return sparse;
}

/** The document decoded, with the idle compaction mode in both fields, as T3 has it on every load ("The defaults gain
 * the field too, which tells clients this server reads modes.") and after every patch. */
function decodeSettings(raw: Record<string, unknown>): Record<string, unknown> {
	const settings = Schema.decodeUnknownSync(Schema.toCodecJson(ServerSettings))(raw);
	return withIdleCompaction(settings, globalIdleCompaction(settings)) as Record<string, unknown>;
}

/**
 * T3's `patchedIdleCompaction` (`packages/shared/src/serverSettings.ts`, not exported). A client from before
 * `idleCompaction` patches the old boolean switch. Turning it off keeps "Never" rather than reverting to the default.
 */
function patchedIdleCompaction(current: ServerSettings, patch: ServerSettingsPatch): IdleCompactionMode {
	if (patch.idleCompaction !== undefined) return patch.idleCompaction;
	const legacy = patch.compactIdleThreads;
	if (legacy === undefined) return globalIdleCompaction(current);
	if (typeof legacy === "string") return legacy;
	if (legacy) return "beforeCacheExpires";
	return globalIdleCompaction(current) === "off" ? "off" : "onReturn";
}

/** The settings a stored document answers: the decoded document, with the provider facts filled in where the file
 * is silent (`HOST_PROVIDER_FACTS`). */
function withProviderFacts(full: Record<string, unknown>, raw: Record<string, unknown>): ServerSettings {
	// A copy: the facts answer this host; they do not edit the document a patch merges into. An unnamed
	// `providerInstances` is answered the host's instances; one the file names owns itself (a client-mutated map —
	// emptied included — keeps its bytes, so a deleted instance stays deleted).
	const settings = { ...full } as ServerSettings;
	if (raw.providerInstances === undefined) {
		(settings as { providerInstances: Record<string, ProviderInstanceConfig> }).providerInstances = { ...HOST_PROVIDER_FACTS };
	}
	return settings;
}

/** A `create` for an instance id the document already has (T3's `ensureProviderInstanceMutationAllowed`). */
export class ProviderInstanceExists extends Error {
	readonly instanceId: string;
	constructor(instanceId: string) {
		super(`Provider instance ${instanceId} already exists`);
		this.instanceId = instanceId;
	}
}

/** The settings file changed under the store and cannot be read: T3's `read-file` refusal. */
export class SettingsReadError extends Error {
	constructor(cause: unknown) {
		super(`The settings file cannot be read: ${messageOf(cause)}`, { cause });
	}
}

/** The live `ServerSettings` document: the sparse file read at start, kept in memory, every mutation validated,
 * persisted, and announced. Missing is the defaults; unparseable is a fatal `ConfigError` naming the file (state.md). */
export class ServerSettingsStore {
	readonly #file: string;
	/** The stored document decoded over the defaults — the merge base. The provider facts are answers, not bytes. */
	#full: Record<string, unknown>;
	/** The settings the document answers, provider facts included. */
	#settings: ServerSettings;
	readonly #listeners = new Set<() => void>();

	/** The file's text when it was last read or written: an update re-reads the file, and a different text is an edit
	 * made outside this store, which becomes the merge base (T3 merges into what is on disk, not into its cache). */
	#text: string | undefined;

	private constructor(file: string, raw: Record<string, unknown>, text: string | undefined) {
		this.#text = text;
		this.#file = file;
		this.#full = decodeSettings(raw);
		this.#settings = withProviderFacts(this.#full, raw);
	}

	static open(dataDir: string): ServerSettingsStore {
		const file = join(dataDir, SETTINGS_FILE);
		let text: string;
		try {
			text = readFileSync(file, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return new ServerSettingsStore(file, {}, undefined);
			throw error;
		}
		let raw: unknown;
		try {
			raw = text.trim() === "" ? {} : JSON.parse(text);
		} catch (error) {
			fail(file, (error as Error).message);
		}
		if (!isPlainObject(raw)) fail(file, "the settings file must contain a JSON object");
		return new ServerSettingsStore(file, raw, text); // the constructor's decode validates; a refusal names the file.
	}

	get path(): string {
		return this.#file;
	}

	current(): ServerSettings {
		return this.#settings;
	}

	/** The settings as the file has them now: an edit made since this store last read or wrote it is taken up, as
	 * `update` takes it up, so a check before a write sees what the write will be merged into. */
	stored(): ServerSettings {
		this.#reload();
		return this.#settings;
	}

	/** `server.updateSettings`: T3's patch merged into the decoded document, then the model-preference ops folded in
	 * (they read the current lists, not the file): both preference keys are stripped from the merge and committed from
	 * the fold. */
	update(patch: ServerSettingsPatch): ServerSettings {
		this.#reload();
		return this.#commit(this.#withStoredSecrets(this.#patched(patch)), false);
	}

	/** The document with a client's patch applied, by T3's rules for a patch as far as they are replicated here
	 * (`applyServerSettingsPatch`): with or without a provider-instance change beside it. */
	#patched(patch: ServerSettingsPatch): Record<string, unknown> {
		const patchForMerge: Record<string, unknown> = { ...patch };
		for (const key of MODEL_PREF_KEYS) delete patchForMerge[key];
		// Entry replacement, as T3's: deepMerge would keep keys the client meant to clear.
		delete patchForMerge.projectSettingsOverrides;
		// Each server is replaced whole: deepMerge would mix a stdio and an http transport, or keep a variable the client
		// removed (T3's words), and would store a removal's `null`.
		delete patchForMerge.mcpServers;
		// T3's background activity, below; deepMerge would mix two Durations into a plain object the save refuses.
		for (const key of ["automaticGitFetchInterval", "providerHealthRefreshInterval", "backgroundActivityProfile", "backgroundActivity"]) delete patchForMerge[key];
		delete patchForMerge.sourceControlHosts;
		delete patchForMerge.worktreeCleanup;
		// Merged per entry too, as T3's: deepMerge would store a removal's `null`, which the save then refuses.
		for (const key of ENTRY_KEYS) delete patchForMerge[key];
		const merged = deepMerge(this.#full, patchForMerge);
		// Replaced whole, as T3's patch does: deepMerge would keep the options of the model picked before.
		for (const key of WHOLE_VALUE_KEYS) if (patch[key] !== undefined) merged[key] = patch[key];
		if (patch.mcpServers !== undefined) merged.mcpServers = mergeSettingsEntries(this.#full.mcpServers as Record<string, unknown>, patch.mcpServers);
		for (const key of ENTRY_KEYS) if (patch[key] !== undefined) merged[key] = mergeSettingsEntries(this.#full[key] as Record<string, unknown>, patch[key] as Record<string, unknown>);
		// T3's: custom rules are completed from the stored ones, else from the machine's storage cleanup; `off` drops them.
		if (patch.worktreeCleanup !== undefined) {
			const storageCleanup = merged.storageCleanup as Record<string, unknown>;
			const current = this.#full.worktreeCleanup as { mode: string; rules?: Record<string, unknown> } | null;
			merged.worktreeCleanup =
				patch.worktreeCleanup?.mode === "custom"
					? {
							mode: "custom" as const,
							rules: {
								worktreeKeepWhen: storageCleanup.worktreeKeepWhen,
								worktreeAfterDays: storageCleanup.worktreeAfterDays,
								worktreeSettledAfterDays: storageCleanup.worktreeSettledAfterDays,
								worktreeOnMerge: storageCleanup.worktreeOnMerge,
								worktreeOnDelete: storageCleanup.worktreeOnDelete,
								worktreeUnchanged: storageCleanup.worktreeUnchanged,
								...(current?.mode === "custom" ? current.rules : {}),
								...patch.worktreeCleanup.rules,
							},
						}
					: patch.worktreeCleanup;
		}
		// T3's: "Per host, a patched field replaces the saved one: deepMerge would keep a cleared account pin." "Older clients
		// send the whole token map; a host missing from it keeps its saved token. An empty map still clears them all."
		if (patch.sourceControlHosts !== undefined) {
			const current = this.#full.sourceControlHosts as Record<string, Record<string, unknown> | undefined>;
			merged.sourceControlHosts = {
				...current,
				...Object.fromEntries(
					Object.entries(patch.sourceControlHosts).map(([kind, fields]) => {
						const saved = current[kind];
						return [kind, { ...saved, ...fields, ...(isPlainObject(fields.tokens) && Object.keys(fields.tokens).length > 0 ? { tokens: { ...byHost(saved?.tokens), ...byHost(fields.tokens) } } : {}) }];
					}),
				),
			};
		}
		// T3's: the patch's profile, with its overrides whole, over the current settings normalized; an older client's
		// interval or profile field makes a custom profile; the resolved intervals and profile are kept beside it.
		const { automaticGitFetchInterval, providerHealthRefreshInterval, backgroundActivityProfile, backgroundActivity } = patch;
		const currentBackgroundActivity = normalizeServerBackgroundActivitySettings(this.#full as ServerSettings);
		const backgroundActivityPatch =
			backgroundActivityProfile !== undefined
				? {
						schemaVersion: 1 as const,
						profile: automaticGitFetchInterval !== undefined || providerHealthRefreshInterval !== undefined ? ("custom" as const) : backgroundActivityProfile,
						...(automaticGitFetchInterval !== undefined || providerHealthRefreshInterval !== undefined ? { baseProfile: backgroundActivityProfile } : {}),
						overrides: {
							...(automaticGitFetchInterval !== undefined ? { automaticGitFetchInterval } : {}),
							...(providerHealthRefreshInterval !== undefined ? { providerHealthRefreshInterval } : {}),
						},
					}
				: automaticGitFetchInterval !== undefined || providerHealthRefreshInterval !== undefined
					? {
							schemaVersion: 1 as const,
							profile: "custom" as const,
							baseProfile: getBackgroundActivityBaseProfile(currentBackgroundActivity),
							overrides: {
								...(currentBackgroundActivity.profile === "custom" ? currentBackgroundActivity.overrides : {}),
								...(automaticGitFetchInterval !== undefined ? { automaticGitFetchInterval } : {}),
								...(providerHealthRefreshInterval !== undefined ? { providerHealthRefreshInterval } : {}),
							},
						}
					: undefined;
		const normalizedBackgroundActivity = normalizeBackgroundActivitySettings(
			backgroundActivity !== undefined
				? { ...(deepMerge(currentBackgroundActivity, backgroundActivity) as BackgroundActivitySettings), ...(backgroundActivity.overrides !== undefined ? { overrides: backgroundActivity.overrides } : {}) }
				: (backgroundActivityPatch ?? currentBackgroundActivity),
		);
		const resolvedBackgroundActivity = resolveBackgroundActivitySettings(normalizedBackgroundActivity);
		merged.backgroundActivity = normalizedBackgroundActivity;
		merged.automaticGitFetchInterval = resolvedBackgroundActivity.automaticGitFetchInterval;
		merged.providerHealthRefreshInterval = resolvedBackgroundActivity.providerHealthRefreshInterval;
		merged.backgroundActivityProfile = resolvedBackgroundActivity.profile;
		const { favorites, providerModelPreferences } = applyModelPreferences(this.#full, patch);
		const projectSettingsOverrides = patch.projectSettingsOverrides === undefined ? {} : { projectSettingsOverrides: Object.fromEntries(Object.entries(mergeProjectSettingsOverridesPatch(this.#full.projectSettingsOverrides as Record<string, ProjectSettingsOverrides>, patch.projectSettingsOverrides)).filter(([, entry]) => Object.keys(entry).length > 0)) };
		const next = withIdleCompaction({ ...merged, favorites, providerModelPreferences, ...projectSettingsOverrides } as ServerSettings, patchedIdleCompaction(this.#full as ServerSettings, patch));
		// T3's: another model starts with the options the patch gives; options alone are merged by id, and none clear them.
		const selectionPatch = patch.textGenerationModelSelection;
		if (!selectionPatch) return next as Record<string, unknown>;
		const current = this.#full.textGenerationModelSelection as ModelSelection;
		const instanceId = selectionPatch.instanceId ?? current.instanceId;
		const model = selectionPatch.model ?? current.model;
		const options = shouldReplaceTextGenerationModelSelection(selectionPatch) ? selectionPatch.options : mergeModelSelectionOptionsById({ current: current.options, patch: selectionPatch.options });
		return { ...next, textGenerationModelSelection: createModelSelection(instanceId, model, options) };
	}

	/** `providerInstanceMutation` + patch against one snapshot (T3's `updateProviderInstance`): a `create` for an id
	 * the document has is refused, `upsert`/`create` set, `delete` removes. */
	updateProviderInstance(mutation: ProviderInstanceMutation, patch: ServerSettingsPatch = {}): ServerSettings {
		this.#reload();
		const instances: Record<string, unknown> = isPlainObject(this.#full.providerInstances) ? { ...this.#full.providerInstances } : {};
		if (mutation.operation === "create" && instances[mutation.instanceId] !== undefined) throw new ProviderInstanceExists(mutation.instanceId);
		const removedDriver = (instances[mutation.instanceId] as { driver?: unknown } | undefined)?.driver;
		if (mutation.operation === "upsert" || mutation.operation === "create") instances[mutation.instanceId] = mutation.instance;
		else delete instances[mutation.instanceId];
		const next: Record<string, unknown> = { ...this.#patched(patch), providerInstances: instances };
		// T3 0.1.14: "A new instance given the same id must not inherit the removed one's per-project switch"; resetting a
		// built-in default keeps them.
		if (mutation.operation !== "upsert" && mutation.operation !== "create" && typeof removedDriver === "string" && mutation.instanceId !== defaultInstanceIdForDriver(removedDriver as ProviderDriverKind)) {
			const overrides = (isPlainObject(next.projectSettingsOverrides) ? next.projectSettingsOverrides : {}) as Record<string, ProjectSettingsOverrides | undefined>;
			next.projectSettingsOverrides = Object.fromEntries(
				Object.entries(overrides).map(([projectId, entry]) => {
					if (entry?.providerInstances?.[mutation.instanceId as never] === undefined) return [projectId, entry];
					const { [mutation.instanceId]: _removed, ...others } = entry.providerInstances as Record<string, unknown>;
					return [projectId, { ...entry, providerInstances: others }];
				}),
			);
		}
		return this.#commit(this.#withStoredSecrets(next), true);
	}

	/** A client is sent the settings redacted (`redactServerSettingsForClient`): what it sends back redacted keeps the
	 * values this document holds (`withStoredSecrets`). */
	#withStoredSecrets(next: Record<string, unknown>): Record<string, unknown> {
		return withStoredSecrets(this.#full as ServerSettings, next as ServerSettings) as Record<string, unknown>;
	}

	subscribe(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Take up an edit made to the file since this store last read or wrote it. A file that no longer parses is refused
	 * with `SettingsReadError` and left as it is: writing the merge over it would throw the edit away. */
	#reload(): void {
		let text: string | undefined;
		try {
			text = readFileSync(this.#file, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new SettingsReadError(error);
		}
		if (text === this.#text) return;
		let raw: unknown;
		try {
			raw = text === undefined || text.trim() === "" ? {} : JSON.parse(text);
		} catch (error) {
			throw new SettingsReadError(error);
		}
		if (!isPlainObject(raw)) throw new SettingsReadError(new Error("the settings file must contain a JSON object"));
		let full: Record<string, unknown>;
		try {
			full = decodeSettings(raw);
		} catch (error) {
			throw new SettingsReadError(error);
		}
		this.#text = text;
		this.#full = full;
		this.#settings = withProviderFacts(full, raw);
	}

	#commit(merged: Record<string, unknown>, clientWroteInstances: boolean): ServerSettings {
		let sparse: Record<string, unknown>;
		let full: Record<string, unknown>;
		try {
			// Stripped, then encoded, as T3 writes it (`encodeServerSettingsJson`): a Duration is stored as its milliseconds.
			sparse = Schema.encodeUnknownSync(Schema.toCodecJson(ServerSettings))(persisted(merged, clientWroteInstances)) as Record<string, unknown>;
			full = decodeSettings(sparse); // the decode the NEXT boot performs; a refusal leaves the file alone.
		} catch (error) {
			fail(this.#file, (error as Error).message);
		}
		writeJsonAtomic(this.#file, sparse);
		this.#text = `${JSON.stringify(sparse, null, 2)}
`;
		this.#full = full;
		this.#settings = withProviderFacts(full, sparse);
		for (const listener of this.#listeners) listener();
		return this.#settings;
	}
}
