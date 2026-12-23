// Upstream prompt-processing progress. Only providers that report real prompt-reading progress (llama.cpp's
// `prompt_progress` SSE chunks) get a status row; no local timing guess is used, so the row cannot appear while a
// request is merely queued or slow to answer without evidence of reading.

/** One `prompt_progress` report from llama.cpp (fields: total, cache, processed, time_ms). */
export interface ProviderPromptProgress {
	readonly total: number;
	readonly processed: number;
	readonly cache: number;
	/** (processed - cache) / (total - cache), clamped to 0..1; this is the timed reading progress. */
	readonly percent: number;
	readonly timeMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNonNegative(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Whether a raw provider stream event proves the endpoint is llama.cpp (prompt_progress or timings chunks). */
export function isLlamaProviderEvent(event: unknown): boolean {
	return isRecord(event) && (event.prompt_progress !== undefined || event.timings !== undefined);
}

/** Parse a raw provider event's `prompt_progress`; undefined for events without usable numbers. */
export function promptProgressOf(event: unknown): ProviderPromptProgress | undefined {
	if (!isRecord(event)) return undefined;
	const raw = event.prompt_progress;
	if (!isRecord(raw)) return undefined;
	const total = finiteNonNegative(raw.total);
	const processed = finiteNonNegative(raw.processed);
	if (total === undefined || total <= 0 || processed === undefined) return undefined;
	const cache = Math.min(finiteNonNegative(raw.cache) ?? 0, total);
	const work = total - cache;
	const done = Math.max(0, processed - cache);
	const percent = work <= 0 ? 1 : Math.min(1, Math.max(0, done / work));
	const timeMs = finiteNonNegative(raw.time_ms);
	return { total, processed, cache, percent, ...(timeMs === undefined ? {} : { timeMs }) };
}

/** 200000 -> "200K", 1280 -> "1.3K", 1234567 -> "1.2M". */
export function formatPromptTokens(count: number): string {
	if (count < 1000) return `${Math.round(count)}`;
	if (count < 10000) return `${(count / 1000).toFixed(1)}K`;
	if (count < 1_000_000) return `${Math.round(count / 1000)}K`;
	return `${(count / 1_000_000).toFixed(1)}M`;
}

/** The percentage the row shows: rounded to a whole percent, capped at 99 while reading is not done. */
export function promptProgressPercent(progress: ProviderPromptProgress): number {
	return Math.min(99, Math.round(progress.percent * 100));
}

/** Whether upstream progress should show the row: not at 100%, and never 0% (llama.cpp sends an initial 0% report). */
export function promptProgressVisible(progress: ProviderPromptProgress): boolean {
	return progress.percent < 1 && promptProgressPercent(progress) > 0;
}

/** e.g. "Reading 200K tokens... 15%". Progress is not shown at 100% (reading is done). */
export function promptProgressTitle(progress: ProviderPromptProgress): string {
	return `Reading ${formatPromptTokens(progress.total)} tokens... ${promptProgressPercent(progress)}%`;
}

/** Expanded-row detail: processed / total tokens, cached count and elapsed reading time. */
export function promptProgressOutput(progress: ProviderPromptProgress): string {
	const cached = progress.cache > 0 ? ` (${formatPromptTokens(progress.cache)} cached)` : "";
	const elapsed = progress.timeMs === undefined ? "" : ` · ${(progress.timeMs / 1000).toFixed(progress.timeMs >= 10_000 ? 0 : 1)}s`;
	return `${formatPromptTokens(progress.processed)} of ${formatPromptTokens(progress.total)} tokens read${cached}${elapsed}`;
}
