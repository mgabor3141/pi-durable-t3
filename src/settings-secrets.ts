// T3's handling of the secrets in its settings, replicated as far as a client sees it: what a client is sent
// (`redactServerSettingsForClient`, `apps/server/src/serverSettings.ts`), and what a client's write of the redacted form
// keeps. T3's own walks keep T3's names and shapes (`settingsSecrets.ts`, `mcpServerSecrets.ts`,
// `sourceControl/sourceControlHostSecrets.ts`). T3 moves a sensitive value into its secret store and keeps an empty value
// and a marker in its file; this host keeps the value in the settings file (state.md), so a redacted value a client
// writes back takes the stored one from the document the write replaces (`withStoredSecrets`).
import { AntigravitySettings, ClaudeSettings, CloudSpeechCredentials, CodexSettings, EasDeviceHostConfig, isSecretReference, type McpServerConfig, type McpServerOAuth, type McpServerProjectOverride, type McpServerVariable, type ProjectSettingsOverrides, type ProviderInstanceConfig, type ProviderInstanceId, secretSettingsFields, type ServerSettings, SimlockDeviceHostConfig, TextGeneratorConfig, UsageLimitSourceConfig, type UsageLimitSourceId } from "@t3tools/contracts";
import { redactConfiguredUrl } from "@t3tools/shared/httpObservability";
import * as Predicate from "effect/Predicate";

export const SECRET_REDACTED = "\u2022\u2022\u2022\u2022\u2022\u2022";

/** T3's `providerSecretFields`. The provider packages' settings schemas are not among this package's dependencies, so
 * theirs are read from T3's source (each `settings.ts` of `packages/provider-…`): only OpenCode's has one; Cursor's, Kiro's,
 * Muse's, pi's and the ACP registry's have none. */
const providerSecretFields = new Map<string, ReadonlyArray<string>>([
	["codex", secretSettingsFields(CodexSettings)],
	["claudeAgent", secretSettingsFields(ClaudeSettings)],
	["antigravity", secretSettingsFields(AntigravitySettings)],
	["opencode", ["serverPassword"]],
]);
const usageLimitSecretFields = secretSettingsFields(UsageLimitSourceConfig);
const textGeneratorSecretFields = secretSettingsFields(TextGeneratorConfig);
const voiceSecretFields = secretSettingsFields(CloudSpeechCredentials);
const easDeviceHostSecretFields = secretSettingsFields(EasDeviceHostConfig);
const simlockDeviceHostSecretFields = secretSettingsFields(SimlockDeviceHostConfig);
const encode = (value: string) => Buffer.from(value, "utf8").toString("base64url");

/** T3's `SOURCE_CONTROL_HOST_SECRET_FIELDS`. The source control definitions are not among this package's dependencies,
 * so the fields are read from T3's source (each `shared/definition.ts` of `packages/source-control-…`): GitHub and TanStack
 * Source take `hostCredentialSettingsFields`; Bitbucket and GitCafe declare their own; the other hosts have none. */
const SOURCE_CONTROL_HOST_SECRET_FIELDS: ReadonlyMap<string, ReadonlyArray<string>> = new Map([
	["github", ["tokens", "signIns"]],
	["tanstack-source", ["tokens", "signIns"]],
	["bitbucket", ["accessToken", "apiToken"]],
	["gitcafe", ["token"]],
]);

/** The secret store entry for one slot; names stay stable across releases. */
function sourceControlHostSecretName(slot: { readonly kind: string; readonly field: string; readonly serverHost: string | null }): string {
	return slot.serverHost === null ? `source-control-${encode(slot.kind)}-${encode(slot.field)}` : `source-control-${encode(slot.kind)}-${encode(slot.field)}-${encode(slot.serverHost.trim().toLowerCase())}`;
}

function readSecretFieldValues(value: unknown): ReadonlyArray<readonly [serverHost: string | null, value: string]> {
	if (typeof value === "string") return [[null, value]];
	if (isSecretReference(value)) return [];
	if (value === null || typeof value !== "object" || Array.isArray(value)) return [];
	return Object.entries(value).flatMap(([serverHost, entry]) => (typeof entry === "string" ? [[serverHost.trim().toLowerCase(), entry] as const] : []));
}

function writeSecretFieldValues(original: unknown, values: ReadonlyArray<readonly [serverHost: string | null, value: string]>): unknown {
	if (typeof original === "string") return values[0]?.[1] ?? "";
	if (isSecretReference(original)) return original;
	const sources = original !== null && typeof original === "object" && !Array.isArray(original) ? Object.entries(original).flatMap(([serverHost, entry]) => (isSecretReference(entry) ? [[serverHost.trim().toLowerCase(), entry] as const] : [])) : [];
	return Object.fromEntries([...sources, ...values.map(([serverHost, value]) => [serverHost ?? "", value] as const)]);
}

export interface SettingsSecret {
	readonly secretName: string;
	readonly kind: "field" | "environment";
	readonly value: string;
	readonly redacted: boolean;
	readonly sensitive: boolean;
	readonly providerInstanceId?: string;
	readonly environmentVariable?: string;
}

type SecretValue = Pick<SettingsSecret, "value" | "redacted">;
type SecretSlotName = (field: string, serverHost: string | null) => string;
type SecretFieldsMapper = (fields: Readonly<Record<string, unknown>>, secretFields: ReadonlyArray<string>, name: SecretSlotName) => Record<string, unknown>;
type ProviderEnvironment = NonNullable<ProviderInstanceConfig["environment"]>;

export function mapSettingsSecrets(settings: ServerSettings, map: (secret: SettingsSecret) => SecretValue): ServerSettings {
	const mapFields: SecretFieldsMapper = (fields, secretFields, name) => {
		const next = { ...fields };
		for (const field of secretFields) {
			if (!(field in next) || isSecretReference(next[field])) continue;
			next[field] = writeSecretFieldValues(
				next[field],
				readSecretFieldValues(next[field]).map(([serverHost, value]) => {
					const result = map({
						secretName: name(field, serverHost),
						kind: "field",
						value,
						redacted: value === SECRET_REDACTED,
						sensitive: true,
					});
					return [serverHost, result.redacted ? SECRET_REDACTED : result.value] as const;
				}),
			);
		}
		return next;
	};

	return mapSecretFieldGroups(settings, mapFields, (instanceId, environment) =>
		environment.map((variable) => {
			const { valueRedacted: _omit, ...rest } = variable;
			// A secret reference is not itself secret; storage sees the value cleared.
			const reference = typeof variable.value === "string" ? undefined : variable.value;
			const result = map({
				secretName: `provider-env-${encode(instanceId)}-${encode(variable.name)}`,
				kind: "environment",
				value: typeof variable.value === "string" ? variable.value : "",
				redacted: reference === undefined && variable.valueRedacted === true,
				sensitive: variable.sensitive,
				providerInstanceId: instanceId,
				environmentVariable: variable.name,
			});
			if (reference !== undefined) return { ...rest, value: reference };
			return {
				...rest,
				value: result.value,
				...(result.redacted ? { valueRedacted: true } : {}),
			};
		}),
	);
}

function mapSecretFieldGroups(
	settings: ServerSettings,
	mapFields: SecretFieldsMapper,
	mapEnvironment: (instanceId: string, environment: ProviderEnvironment) => ProviderEnvironment = (_instanceId, environment) => environment,
): ServerSettings {
	const providerInstances = Object.fromEntries(
		Object.entries(settings.providerInstances).map(([instanceId, instance]) => {
			const config = instance.config;
			return [
				instanceId,
				{
					...instance,
					...(config !== null && typeof config === "object" && !Array.isArray(config)
						? {
								config: mapFields(
									config as Record<string, unknown>,
									providerSecretFields.get(instance.driver) ?? [],
									(field, serverHost) => `provider-config-${encode(instanceId)}-${encode(instance.driver)}-${encode(field)}` + (serverHost === null ? "" : `-${encode(serverHost)}`),
								),
							}
						: {}),
					...(instance.environment ? { environment: mapEnvironment(instanceId, instance.environment) } : {}),
				},
			];
		}),
	);

	const sourceControlHosts = Object.fromEntries(
		Object.entries(settings.sourceControlHosts).map(([kind, fields]) => [kind, mapFields(fields, SOURCE_CONTROL_HOST_SECRET_FIELDS.get(kind) ?? [], (field, serverHost) => sourceControlHostSecretName({ kind, field, serverHost }))]),
	) as ServerSettings["sourceControlHosts"];

	const usageLimitSources = Object.fromEntries(
		Object.entries(settings.usageLimitSources).map(([id, source]) => [
			id,
			mapFields(source, usageLimitSecretFields, (field, serverHost) => `usage-limit-source-${encode(id)}` + (field === "managementKey" && serverHost === null ? "" : `-${encode(field)}${serverHost === null ? "" : `-${encode(serverHost)}`}`)),
		]),
	) as ServerSettings["usageLimitSources"];

	const textGenerators = Object.fromEntries(
		Object.entries(settings.textGenerators).map(([id, generator]) => [id, mapFields(generator, textGeneratorSecretFields, (field, serverHost) => `text-generator-${encode(id)}-${encode(field)}` + (serverHost === null ? "" : `-${encode(serverHost)}`))]),
	) as ServerSettings["textGenerators"];

	const easDeviceHosts = settings.easDeviceHosts.map(
		(host) => mapFields(host, easDeviceHostSecretFields, (field, serverHost) => `device-host-${encode(host.id)}-${encode(field)}` + (serverHost === null ? "" : `-${encode(serverHost)}`)) as EasDeviceHostConfig,
	);

	// Its own prefix: an Expo and a Simlock host may share an id.
	const simlockDeviceHosts = settings.simlockDeviceHosts.map(
		(host) => mapFields(host, simlockDeviceHostSecretFields, (field, serverHost) => `simlock-device-host-${encode(host.id)}-${encode(field)}` + (serverHost === null ? "" : `-${encode(serverHost)}`)) as SimlockDeviceHostConfig,
	);

	return {
		...settings,
		cloudSpeechCredentials: mapFields(settings.cloudSpeechCredentials, voiceSecretFields, (provider) => `voice-cloud-${provider}`) as ServerSettings["cloudSpeechCredentials"],
		providerInstances,
		sourceControlHosts,
		usageLimitSources,
		textGenerators,
		easDeviceHosts,
		simlockDeviceHosts,
	};
}

/** A URL in the form two spellings of one address share: `URL` normalization, no trailing slash on the path. */
const destination = (url: unknown) => {
	if (typeof url !== "string" || !URL.canParse(url)) return url;
	const parsed = new URL(url);
	parsed.pathname = parsed.pathname.replace(/\/+$/, "");
	return parsed.href;
};

/** Per provider driver, the config field holding a secret and the one naming where it is sent. */
const providerSecretDestinations = new Map<string, readonly [secret: string, url: string]>([["opencode", ["serverPassword", "serverUrl"]]]);

/**
 * `next` with a kept secret cleared when the address it is sent to changed: a saved secret goes
 * only to the address it was saved for. A newly entered secret stays.
 */
function withoutRedirectedSecrets(current: ServerSettings, next: ServerSettings): ServerSettings {
	const kept = (secret: unknown, saved: unknown) =>
		secret === SECRET_REDACTED || (isSecretReference(secret) && isSecretReference(saved) && secret.provider === saved.provider && secret.reference === saved.reference);
	const rebound = <T extends object>(entry: T, previous: object | null | undefined, secret: string, url: string): T => {
		if (previous === null || previous === undefined) return entry;
		const fields = entry as Readonly<Record<string, unknown>>;
		const saved = previous as Readonly<Record<string, unknown>>;
		return destination(saved[url]) !== destination(fields[url]) && kept(fields[secret], saved[secret]) ? { ...entry, [secret]: "" } : entry;
	};
	const simlockHosts = new Map(current.simlockDeviceHosts.map((host) => [host.id, host]));
	return {
		...next,
		providerInstances: Object.fromEntries(
			Object.entries(next.providerInstances).map(([instanceId, instance]) => {
				const fields = providerSecretDestinations.get(instance.driver);
				const previous = current.providerInstances[instanceId as ProviderInstanceId];
				return [
					instanceId,
					fields !== undefined && previous?.driver === instance.driver && Predicate.isObject(instance.config) && Predicate.isObject(previous.config) ? { ...instance, config: rebound(instance.config, previous.config, ...fields) } : instance,
				];
			}),
		) as ServerSettings["providerInstances"],
		usageLimitSources: Object.fromEntries(Object.entries(next.usageLimitSources).map(([id, source]) => [id, rebound(source, current.usageLimitSources[id as UsageLimitSourceId], "managementKey", "url")])) as ServerSettings["usageLimitSources"],
		textGenerators: Object.fromEntries(Object.entries(next.textGenerators).map(([id, generator]) => [id, rebound(generator, current.textGenerators[id as ProviderInstanceId], "apiKey", "baseUrl")])) as ServerSettings["textGenerators"],
		simlockDeviceHosts: next.simlockDeviceHosts.map((host) => rebound(host, simlockHosts.get(host.id), "agentToken", "gatewayUrl")),
	};
}

// T3's MCP server variables (`mcpServerSecrets.ts`): "Servers sit in the environment's `mcpServers` and each project's
// entry; helpers walk both."

/** Where a server lives: the environment, or one project's overrides. */
type McpServerOwner = { readonly kind: "environment" } | { readonly kind: "project"; id: string };

type ServerEntry = McpServerConfig | McpServerProjectOverride;

/** Deterministic per (owner, server, variable kind, variable name). */
function mcpServerSecretName(input: { readonly owner: McpServerOwner; readonly server: string; readonly variableKind: VariableKind; readonly variable: string }): string {
	const owner = input.owner.kind === "environment" ? "env" : `project-${encode(input.owner.id)}`;
	return `mcp-${owner}-${encode(input.server)}-${input.variableKind}-${encode(input.variable)}`;
}

type VariableKind = "env" | "header" | "oauth";

interface VariableSite {
	readonly owner: McpServerOwner;
	readonly server: string;
	readonly variableKind: VariableKind;
	readonly variable: McpServerVariable;
}

type OAuthClientSecret = NonNullable<McpServerOAuth["clientSecret"]>;

/** As a variable, an OAuth client secret shares a header's handling. */
const oauthSecretVariable = (secret: OAuthClientSecret): McpServerVariable => ({
	name: "clientSecret",
	value: secret.value,
	sensitive: secret.sensitive,
	...(secret.valueRedacted === undefined ? {} : { valueRedacted: secret.valueRedacted }),
	...(secret.storedAs === undefined ? {} : { storedAs: { server: secret.storedAs.server, variable: "clientSecret" } }),
});

const oauthSecretOf = (variable: McpServerVariable): OAuthClientSecret => ({
	value: variable.value,
	sensitive: variable.sensitive,
	...(variable.valueRedacted === undefined ? {} : { valueRedacted: variable.valueRedacted }),
	...(variable.storedAs === undefined ? {} : { storedAs: { server: variable.storedAs.server } }),
});

function variablesOf(entry: ServerEntry): ReadonlyArray<{ readonly kind: VariableKind; readonly variable: McpServerVariable }> {
	const transport = entry.transport;
	if (transport === undefined) return [];
	if (transport.type === "stdio") {
		return transport.env.map((variable) => ({ kind: "env", variable }));
	}
	const secret = transport.oauth?.clientSecret;
	return [...transport.headers.map((variable) => ({ kind: "header" as const, variable })), ...(secret === undefined ? [] : [{ kind: "oauth" as const, variable: oauthSecretVariable(secret) }])];
}

function* variableSites(settings: ServerSettings): Generator<VariableSite> {
	for (const [server, entry] of Object.entries(settings.mcpServers)) {
		for (const { kind, variable } of variablesOf(entry)) {
			yield { owner: { kind: "environment" }, server, variableKind: kind, variable };
		}
	}
	for (const [id, overrides] of Object.entries(settings.projectSettingsOverrides)) {
		for (const [server, entry] of Object.entries(overrides.mcpServers ?? {})) {
			for (const { kind, variable } of variablesOf(entry)) {
				yield { owner: { kind: "project", id }, server, variableKind: kind, variable };
			}
		}
	}
}

const siteSecretName = (site: VariableSite) => mcpServerSecretName({ owner: site.owner, server: site.server, variableKind: site.variableKind, variable: site.variable.name });

/**
 * Rebuild every server in `settings` with `map` applied to each variable.
 * Returns the input unchanged when no server has variables.
 */
function mapVariables(settings: ServerSettings, map: (site: VariableSite) => McpServerVariable): ServerSettings {
	const mapEntry = <Entry extends ServerEntry>(owner: McpServerOwner, server: string, entry: Entry): Entry => {
		const transport = entry.transport;
		if (transport === undefined) return entry;
		if (transport.type === "stdio") {
			if (transport.env.length === 0) return entry;
			return {
				...entry,
				transport: {
					...transport,
					env: transport.env.map((variable) => map({ owner, server, variableKind: "env", variable })),
				},
			};
		}
		const secret = transport.oauth?.clientSecret;
		if (transport.headers.length === 0 && secret === undefined) return entry;
		return {
			...entry,
			transport: {
				...transport,
				headers: transport.headers.map((variable) => map({ owner, server, variableKind: "header", variable })),
				...(transport.oauth === undefined || secret === undefined
					? {}
					: {
							oauth: {
								...transport.oauth,
								clientSecret: oauthSecretOf(map({ owner, server, variableKind: "oauth", variable: oauthSecretVariable(secret) })),
							},
						}),
			},
		};
	};
	const mcpServers = Object.fromEntries(Object.entries(settings.mcpServers).map(([server, entry]) => [server, mapEntry({ kind: "environment" }, server, entry)])) as ServerSettings["mcpServers"];
	const projectSettingsOverrides = Object.fromEntries(
		Object.entries(settings.projectSettingsOverrides).map(([id, overrides]) => [
			id,
			overrides.mcpServers === undefined
				? overrides
				: ({
						...overrides,
						mcpServers: Object.fromEntries(Object.entries(overrides.mcpServers).map(([server, entry]) => [server, mapEntry({ kind: "project", id }, server, entry)])),
					} satisfies ProjectSettingsOverrides),
		]),
	) as ServerSettings["projectSettingsOverrides"];
	return { ...settings, mcpServers, projectSettingsOverrides };
}

/** What a client sees: sensitive values blanked, with a flag that one is stored. */
function redactMcpServerSecrets(settings: ServerSettings): ServerSettings {
	return mapVariables(settings, ({ variable }) => {
		if (!variable.sensitive) {
			const { valueRedacted: _omit, ...rest } = variable;
			return rest;
		}
		return {
			...variable,
			value: "",
			...(variable.value.length > 0 || variable.valueRedacted ? { valueRedacted: true } : {}),
		};
	});
}

/** T3's `planMcpServerSecrets` and the materializing read after it, for a store that keeps the values in the file: "A
 * redacted variable keeps its secret (moved when `storedAs` names a rename, or taken from a hand-edited inline value); a
 * typed value replaces it; empty or non-sensitive removes it." */
function withStoredMcpServerSecrets(current: ServerSettings, next: ServerSettings): ServerSettings {
	const stored = new Map<string, McpServerVariable>();
	for (const site of variableSites(current)) {
		if (site.variable.sensitive) stored.set(siteSecretName(site), site.variable);
	}
	return mapVariables(next, (site) => {
		const secretName = siteSecretName(site);
		const { valueRedacted: _omit, storedAs, ...plain } = site.variable;
		if (!plain.sensitive || plain.value.length > 0 || !site.variable.valueRedacted) return plain;
		const from = storedAs === undefined ? secretName : siteSecretName({ ...site, server: storedAs.server, variable: { ...plain, name: storedAs.variable } });
		const previous = stored.get(from);
		// Nothing stored for it (a hand edit left only the marker): it shows as empty, as T3 shows it.
		if (previous === undefined || previous.valueRedacted) return plain;
		return { ...plain, value: previous.value };
	});
}

const mapObservabilityUrls = (observability: ServerSettings["observability"], f: (url: string, key: keyof ServerSettings["observability"]) => string): ServerSettings["observability"] => ({
	otlpTracesUrl: f(observability.otlpTracesUrl, "otlpTracesUrl"),
	otlpMetricsUrl: f(observability.otlpMetricsUrl, "otlpMetricsUrl"),
	otlpLogsUrl: f(observability.otlpLogsUrl, "otlpLogsUrl"),
});

/** A client shown a saved OTLP URL redacted can send that form back; it keeps the saved URL. */
function withEchoedObservabilityUrls(current: ServerSettings, next: ServerSettings): ServerSettings {
	return {
		...next,
		observability: mapObservabilityUrls(next.observability, (url, key) => {
			const saved = current.observability[key];
			return url !== saved && url === redactConfiguredUrl(saved) ? saved : url;
		}),
	};
}

/**
 * T3's `redactServerSettingsForClient`, for a client of this release: such a client declares that it reads secret
 * references and every usage limit source (`compatibility.ts` in T3's client runtime), so T3's shaping for older clients
 * does not apply. T3 also strips the config of a secret provider kind it has not loaded; this host loads none, and that
 * is not replicated (capabilities.md, Settings).
 */
export function redactServerSettingsForClient(settings: ServerSettings): ServerSettings {
	const redacted = mapSettingsSecrets(settings, (secret) => (secret.sensitive ? { value: "", redacted: secret.redacted || secret.value.length > 0 } : { value: secret.value, redacted: false }));
	return redactMcpServerSecrets({
		...redacted,
		observability: mapObservabilityUrls(redacted.observability, redactConfiguredUrl),
	});
}

/**
 * The document a client's write leaves, with what the client was sent redacted and sent back as it was: T3's
 * `updateAndPersistSettings` (a redirected secret cleared, an echoed OTLP URL kept) and `persistSettingsSecrets` (a
 * redacted value keeps the stored one, a typed value replaces it, an empty one or a variable no longer sensitive clears
 * it), with the stored value taken from `current`, the document the write replaces, where T3 takes it from its store.
 */
export function withStoredSecrets(current: ServerSettings, next: ServerSettings): ServerSettings {
	const updated = withoutRedirectedSecrets(current, withEchoedObservabilityUrls(current, next));
	// Only sensitive rows own a stored secret; a value saved redacted by hand is none.
	const stored = new Map<string, string>();
	mapSettingsSecrets(current, (secret) => {
		if (secret.sensitive && !secret.redacted && secret.value.length > 0) stored.set(secret.secretName, secret.value);
		return secret;
	});
	const settings = mapSettingsSecrets(updated, (secret) => {
		// A redacted value with nothing stored shows as empty, as T3's does.
		if (secret.sensitive && secret.redacted) return { value: stored.get(secret.secretName) ?? "", redacted: false };
		return { value: secret.value, redacted: false };
	});
	return withStoredMcpServerSecrets(current, settings);
}
