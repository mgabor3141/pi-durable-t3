// The T3 facet's configuration: the integrator-owned static fields from `attachT3`, the live project registry
// (`../registry.ts`), and the live settings store over the state dir (`../settings.ts`). The facet reads them live.
import type { Context } from "@earendil-works/chord/context";
import type { RemoteAccess } from "./remote-access.ts";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { ProjectRegistry } from "../registry.ts";
import type { ServerSettingsStore } from "../settings.ts";
import type { TitleThread } from "./title-thread.ts";
import type { PreviewBrowserConfig } from "./preview-config.ts";
import type { TerminalBackend } from "./terminal-backend.ts";
import type { RpcLog } from "./logging.ts";
import type { HostRoute } from "./host-route.ts";
import type { HostCommand, HostCommandClient } from "./host-command.ts";
import type { MessageOrigin } from "./message-origin.ts";
import type { Provenance } from "../thread-records.ts";
import type { SectionChange } from "./prompt-updates.ts";
import type { NotifyUser } from "./notify-user.ts";
import type { ReadHostPressure } from "./host-pressure-config.ts";
import type { DictationConfig } from "../dictation-config.ts";

export type { TitleThread, TitleThreadRequest } from "./title-thread.ts";

/** The facet's integrator-owned fields, assembled once from `attachT3`'s options. */
interface FacetConfig {
	readonly host: string;
	readonly port: number;
	readonly label: string;
	/** The bridge's dir (T3's `baseDir`): `t3-settings.json`, `auth.json` and `uploads/` (attachments not yet sent). */
	readonly stateDir: string;
	/** The environment T3 works in: its `cwd` is the root of every absolute path in the protocol. */
	readonly env: ExecutionEnv;
	/** Invocation context for the environment. */
	readonly context?: Context;
	/** Where sent attachments live in `env`, each named to the model by path; `undefined` takes no attachments. */
	readonly attachmentsDir?: string;
	/** T3 0.1.17's composer-pasted secrets: owner-only files under `<dir>/<32 hex>`; absent: `pastedSecretFiles` is off. */
	readonly pastedSecretFilesDir?: string;
	/** T3's dictation destination: an OpenAI-compatible transcription endpoint to forward recordings to. */
	readonly dictation?: DictationConfig;
	/** The Scratch project's root, when the feature is on; `undefined` refuses `projects.ensureScratch`. */
	readonly scratchDir: string | undefined;
	readonly tokenTtlSeconds: number;
	readonly corsOrigins: readonly string[];
	/** A built T3 web app's directory, served at `/` with the SPA fallback (T3's static route). `undefined`: no web app is served. */
	readonly staticDir: string | undefined;
	/** A route the integrator runs (its own tailnet node, an SSH relay), advertised to T3. Absent: none. */
	readonly remoteAccess?: RemoteAccess;
	/** Where a webhook's sender reaches this host (`https://host`), read at each use: the URL a webhook task shows.
	 * Absent, or nothing: a task shows its path only. */
	readonly webhookOrigin?: () => string | undefined;
	/** Title generation, delegated to the integrator. Absent: seeds and renames work, "Regenerate title" is refused. */
	readonly titleThread?: TitleThread;
	/** The Harness's `settings.retry.maxRetries`, for the retry row's "3/64". */
	readonly maxRetries?: number;
	/** The host's words for a change of its system prompt. Absent: "System prompt updated: " and the sections' keys. */
	readonly promptUpdateTitle?: (changes: readonly SectionChange[]) => string | undefined;
	/** The browser for T3's server preview panel: a CDP endpoint, or a connection the host owns (`source`). Absent: `preview.*` stays unsupported. */
	readonly preview?: PreviewBrowserConfig;
	/** Where T3's integrated terminal shells run. Absent: local PTYs in the bridge's container. */
	readonly terminal?: TerminalBackend;
	readonly routes?: readonly HostRoute[];
	/** Slash commands of the integrator's own (`HostCommand`). */
	readonly commands?: readonly HostCommand[];
	/** A hidden block the model reads before a message's text, first in its content: the integrator's sender block. */
	readonly messagePrefix?: (input: {
		readonly provenance: Provenance;
		readonly client?: HostCommandClient;
		readonly origin?: MessageOrigin;
		readonly automatic: boolean;
		readonly messageId?: string;
		readonly at: number;
	}) => string | undefined;
	/** Optional per-call RPC observation for debugging the wire. Absent: nothing is called. */
	readonly rpcLog?: RpcLog;
	/** Tells a user who is not looking (`user-notifications.ts`). Absent: nobody is told. */
	readonly notifyUser?: NotifyUser;
	/** The integrator's rewrite of a text the host posts into a thread on an agent's behalf (`automatic`: a child's
	 * report, a notice of its question). Absent: as written. */
	readonly postedText?: (text: string) => string;
	/** Where automation manifests and scripts live, an absolute path in the environment. Absent: automations are off. */
	readonly workflowsDir?: string;
	/** How often automation schedule triggers are checked, milliseconds. Default 5 seconds. */
	readonly automationPollMs?: number;
	/** The integrator's reading of the load on the environment (`host-pressure.ts`). Absent: `hostPressure` is not
	 * advertised. */
	readonly hostPressure?: ReadHostPressure;
}

/** The fully-assembled facet config: the integrator's static fields plus the two live sources of truth. */
export interface BridgeConfig extends FacetConfig {
	/** The live project registry: the shell's `projects`, and what `projects.mutate` writes. */
	readonly registry: ProjectRegistry;
	/** T3's server settings: what `server.getConfig`/`server.updateSettings` answer, and what emits `settingsUpdated`. */
	readonly settings: ServerSettingsStore;
}

/** The single server-level `cwd` T3's ServerConfig shows: the first project's path, else the state dir — a display
 * field, because this host has no working directory of its own (design.md, The model). */
export function serverCwd(config: BridgeConfig): string {
	return config.registry.list()[0]?.cwd ?? config.stateDir;
}

