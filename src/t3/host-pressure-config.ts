// The `hostPressure` hook's types (`host-pressure.ts` polls it). Apart from that file, so the published declarations
// reach no internals.

export type HostPressureLevel = "none" | "elevated" | "severe";

/** T3's `HostPressure` without `severeSince`, which this host keeps (T3's `HostResources` does, from its samples).
 * Byte counts are whole numbers, as T3's schema has them. */
export interface HostPressure {
	readonly memory: HostPressureLevel;
	/** Runnable work waiting for a CPU. */
	readonly cpu: HostPressureLevel;
	/** Work waiting on storage reads and writes. */
	readonly io: HostPressureLevel;
	/** Free space where the agents keep their data. */
	readonly disk: HostPressureLevel;
	/** Free bytes on the fullest of those volumes, coarsely rounded; null when unreadable. */
	readonly diskFreeBytes: number | null;
	/** The largest agents by the resource under pressure; empty while memory and CPU are calm. */
	readonly heaviestAgents: readonly {
		/** Null for a process several threads share. */
		readonly threadId: string | null;
		readonly agent: string;
		readonly memoryBytes: number;
		/** CPU cores in use, coarsely rounded; null until two samples exist. */
		readonly cpuCores: number | null;
	}[];
}

/** The integrator's reading of the environment, at each sample. */
export type ReadHostPressure = () => HostPressure | Promise<HostPressure>;
