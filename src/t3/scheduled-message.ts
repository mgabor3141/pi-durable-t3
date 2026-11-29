// A scheduled task's message: how its id names the task, for the bridge and for an integrator that treats a turn a
// task started differently from one somebody asked for. Apart from the scheduler, so the published declarations reach
// no internals.

/** The message id T3 mints for a fire; the projection reads the task id back out of it. */
export const SCHEDULED_MESSAGE_ID = /^scheduled-task-message:(.+):(?:\d+:(?:scheduled|manual)|webhook:delivery:[^:]+)$/;

/**
 * The scheduled task that sent a message, from the message's entry: its schedule, a run somebody started by hand, or a
 * webhook delivery. `undefined` for a message a person or an agent sent.
 */
export function scheduledTaskOf(entry: { readonly data?: unknown } | undefined): string | undefined {
	const messageId = (entry?.data as { messageId?: unknown } | null | undefined)?.messageId;
	return typeof messageId === "string" ? SCHEDULED_MESSAGE_ID.exec(messageId)?.[1] : undefined;
}
