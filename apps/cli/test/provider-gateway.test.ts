import type {
	AssistantMessageEventStream,
	Context,
	Model,
	ModelsSimpleStreamOptions,
} from "@engineering-runtime/providers";
import { describe, expect, it } from "vitest";
import { ModelRuntimeProviderAdapter } from "../src/core/provider-gateway.ts";

describe("ModelRuntimeProviderAdapter", () => {
	it("delegates native requests without translating their model or options", () => {
		const model = { provider: "provider", id: "model" } as Model<"openai-completions">;
		const context = { systemPrompt: "test", messages: [] } as Context;
		const options = { maxTokens: 42 } as ModelsSimpleStreamOptions;
		const stream = {} as AssistantMessageEventStream;
		let received:
			| { model: Model<"openai-completions">; context: Context; options?: ModelsSimpleStreamOptions }
			| undefined;
		const modelRuntime = {
			streamSimple: (
				receivedModel: Model<"openai-completions">,
				receivedContext: Context,
				receivedOptions?: ModelsSimpleStreamOptions,
			) => {
				received = { model: receivedModel, context: receivedContext, options: receivedOptions };
				return stream;
			},
		};

		const gateway = new ModelRuntimeProviderAdapter(modelRuntime as never);
		expect(
			gateway.invoke({
				taskId: "task-1",
				runId: "run-1",
				model: { provider: model.provider, model: model.id },
				context: { nativeModel: model, context },
				options,
			}),
		).toBe(stream);
		expect(received).toEqual({ model, context, options });
	});
});
