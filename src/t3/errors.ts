/** A command this host refuses, with the message the UI shows. */
export class CommandError extends Error {}

/** T3's `threadIdTaken` (0.1.14): a launch named a thread id that belongs to another thread, so nothing was created;
 * T3's web app gives the draft a new thread id, and the person sends it again. The message is T3's for it. */
export class ThreadIdTakenError extends CommandError {
	constructor() {
		super("Failed to launch thread");
	}
}
