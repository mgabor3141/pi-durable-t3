// Prompt processing: the model request is sent and the provider has not returned anything yet. pi-durable has no
// explicit phase for it, so this extension records the request from a generation hook (`beforeProviderRequest`, which
// runs before the provider request body is sent; `api.now` is the harness clock) and clears it on the terminal response
// (`afterResponse`). The bridge keeps the start in memory, and shows the quiet status row only after the threshold.
import { defineExtension, GenerationTask, hook, type Extension } from "@earendil-works/pi-durable";

/** What the bridge keeps of one prompt processing wait. */
export interface PromptProcessingHost {
	readonly started: (conversationId: number) => void;
	readonly ended: (conversationId: number) => void;
}

export class PromptProcessing {
	#installed = false;
	readonly #host: PromptProcessingHost;

	constructor(host: PromptProcessingHost) {
		this.#host = host;
	}

	/** Whether the host installed the extension: prompt processing is recorded only then. */
	get active(): boolean {
		return this.#installed;
	}

	/** `T3Attachment.promptProcessing`: the generation hooks that record a provider request and its end. */
	extension(): Extension {
		this.#installed = true;
		return defineExtension({
			name: "t3.prompt-processing",
			hooks: [
				hook(GenerationTask, {
					beforeProviderRequest: (_request, api) => {
						this.#host.started(api.conversationId);
						return undefined;
					},
					afterResponse: (_message, api) => {
						this.#host.ended(api.conversationId);
					},
				}),
			],
		});
	}
}
