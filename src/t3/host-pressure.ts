// T3 0.1.14's machine load warnings (`hostPressure`): whether work on the machine is stalling, by cause, sent to the
// config subscribers that ask (`hostPressureUpdated`). T3's server reads its own machine (`HostResources.ts`: Linux
// PSI, the load average, free disk); this host runs its agents' commands in an environment it cannot see into (a
// container, another machine), so the integrator reads it (`attachT3`'s `hostPressure`) and this polls that reading
// as T3 samples its own: every 5 seconds while someone listens, changes only, the latest replayed to whoever joins
// (`HostResources.pressure`), with T3's episode times (`severeSince`) and its rule for readings that fail.
import { CALM_HOST_PRESSURE, HOST_PRESSURE_KINDS, HostPressure as T3HostPressure, type HostPressureSevereSince } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { messageOf } from "../host-errors.ts";
import type { Logger } from "./logging.ts";
import type { ReadHostPressure } from "./host-pressure-config.ts";

// T3's `HostResources.ts`.
const PRESSURE_INTERVAL_MS = 5_000;
// Sampling stops while nobody listens; after a longer gap a problem may have cleared and returned.
const EPISODE_GAP_MS = 30_000;
const MAX_UNREAD_PRESSURE_SAMPLES = 6;

const decodeReading = Schema.decodeUnknownSync(T3HostPressure.mapFields(({ severeSince: _, ...fields }) => fields));

export class HostPressureFeed {
	readonly #read: ReadHostPressure;
	readonly #log: Logger;
	readonly #listeners = new Set<(pressure: T3HostPressure) => void>();
	/** What was last sent while someone listened; a new listener gets it at once (T3's `replay: 1`). */
	#latest: T3HostPressure | undefined;
	#latestJson: string | undefined;
	#severeSince: HostPressureSevereSince = {};
	#lastSampledAt: number | null = null;
	#unread = 0;
	#timer: NodeJS.Timeout | undefined;
	/** Bumped when nobody listens any more, so a reading still on its way is dropped. */
	#round = 0;
	/** The read on its way, if any: a new round waits for it, so there is one read at a time, as T3 samples. */
	#reading: Promise<unknown> | undefined;

	constructor(read: ReadHostPressure, log: Logger) {
		this.#read = read;
		this.#log = log;
	}

	/** Listens: the latest pressure, then each change. Returns the unsubscribe. */
	watch(listener: (pressure: T3HostPressure) => void): () => void {
		this.#listeners.add(listener);
		if (this.#listeners.size === 1) {
			const round = this.#round;
			void (this.#reading ?? Promise.resolve()).then(() => this.#sample(round));
		}
		else if (this.#latest !== undefined) listener(this.#latest);
		return () => {
			if (!this.#listeners.delete(listener) || this.#listeners.size > 0) return;
			// As T3's shared stream ends with its last subscriber: the next one starts it afresh, its first sample sent.
			this.#round++;
			clearTimeout(this.#timer);
			this.#latest = undefined;
			this.#latestJson = undefined;
		};
	}

	async #sample(round: number): Promise<void> {
		// A round that ended while this one waited for the read on its way: a later one has started, or none listens.
		if (round !== this.#round) return;
		const reading$ = (async () => decodeReading(await this.#read()))().then(
			(reading) => ({ reading }),
			(error: unknown) => ({ error }),
		);
		this.#reading = reading$;
		const outcome = await reading$;
		this.#reading = undefined;
		// What a round that ended read is none of the next one's, its failure included.
		if (round !== this.#round) return;
		const reading = "reading" in outcome ? outcome.reading : undefined;
		if ("error" in outcome) {
			if (this.#unread === 0) this.#log.warn("host pressure: cannot read", { error: messageOf(outcome.error) });
			this.#unread++;
		} else this.#unread = 0;
		const now = Date.now();
		const sampledBefore = this.#lastSampledAt;
		this.#lastSampledAt = now;
		// A reading that fails keeps the last one; after six in a row a warning must not stay up long after it ended.
		const next = reading ?? (this.#unread >= MAX_UNREAD_PRESSURE_SAMPLES ? CALM_HOST_PRESSURE : undefined);
		if (next !== undefined) this.#send(next, now, sampledBefore === null || now - sampledBefore > EPISODE_GAP_MS);
		this.#timer = setTimeout(() => void this.#sample(round), PRESSURE_INTERVAL_MS);
	}

	/** `unwatched`: nobody listened for a while, so a problem may have cleared and returned (a new episode). */
	#send(reading: Omit<T3HostPressure, "severeSince">, now: number, unwatched: boolean): void {
		const previous = this.#severeSince;
		this.#severeSince = Object.fromEntries(HOST_PRESSURE_KINDS.flatMap((kind) => (reading[kind] === "severe" ? [[kind, (unwatched ? undefined : previous[kind]) ?? now] as const] : [])));
		const pressure: T3HostPressure = { ...reading, severeSince: this.#severeSince };
		const json = JSON.stringify(pressure);
		if (json === this.#latestJson) return;
		this.#latest = pressure;
		this.#latestJson = json;
		for (const listener of this.#listeners) listener(pressure);
	}
}
