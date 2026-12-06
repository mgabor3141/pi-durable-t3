/** A command this host refuses, with the message the UI shows. */
export class CommandError extends Error {}

/** T3's `threadIdTaken` (0.1.14): a launch named a thread id that belongs to another thread, so nothing was created;
 * T3's web app gives the draft a new thread id, and the person sends it again. The message is T3's for it. */
export class ThreadIdTakenError extends CommandError {
	constructor() {
		super("Failed to launch thread");
	}
}

/** T3's refusal of a launch (its `ThreadLaunchError`): on the wire T3 says "Failed to launch thread" and gives the reason,
 * in its words, as the cause. */
export class ThreadLaunchRefusedError extends CommandError {
	constructor(reason?: string) {
		super("Failed to launch thread", reason === undefined ? undefined : { cause: reason });
	}
}
