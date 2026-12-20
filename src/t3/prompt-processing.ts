// Prompt processing: the model request is sent and the provider is reading the prompt before any output arrives.
// pi-durable exposes no explicit phase, so this extension records the request start from `beforeProviderRequest`
// (a generation hook, with the conversation's provider session id from `ProviderDoc`) and clears on the terminal
// `afterResponse`. The bridge wraps the provider model stream to see raw stream events and only projects the quiet
// status row when an upstream `prompt_progress` percentage has arrived (llama.cpp). No local timeout guess is used.
import { defineExtension, GenerationTask, hook, ProviderDoc, type Extension } from "@earendil-works/pi-durable";

/** What a request start tells the bridge: conversation, persisted provider session and model/payload. */
export interface PromptProcessingStart {
	readonly conversationId: number;
	readonly sessionId?: string;
	readonly model: unknown;
	readonly payload: unknown;
}

/** What the bridge keeps of one provider request: start, upstream progress, and end. */
export interface PromptProcessingHost {
	/** Record the request start; optionally return a replacement provider payload (e.g. llama.cpp `return_progress`). */
	readonly started: (input: PromptProcessingStart) => Promise<unknown | undefined>;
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
					beforeProviderRequest: async (request, api, context) => {
						const provider = await api.snapshot(ProviderDoc, api.conversationId, context).catch(() => undefined);
						const payload = await this.#host.started({
							conversationId: api.conversationId,
							sessionId: provider?.sessionId,
							model: request.model,
							payload: request.payload,
						});
						return payload === undefined ? undefined : { payload };
					},
					afterResponse: (_message, api) => {
						this.#host.ended(api.conversationId);
					},
				}),
			],
		});
	}
}
