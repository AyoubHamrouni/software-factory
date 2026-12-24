import type {
	Api,
	AssistantMessageEventStream,
	Context,
	Model,
	ModelsSimpleStreamOptions,
} from "@engineering-runtime/providers";
import type { ProviderAdapter, ProviderInvocation } from "@engineering-runtime/runtime";
import type { ModelRuntime } from "../models/model-runtime.ts";

export interface CompatibilityProviderContext {
	nativeModel: Model<Api>;
	context: Context;
}

/** Isolates the retained provider transport at one Engineering Runtime-owned boundary. */
export class ModelRuntimeProviderAdapter
	implements ProviderAdapter<CompatibilityProviderContext, ModelsSimpleStreamOptions, AssistantMessageEventStream>
{
	private readonly modelRuntime: ModelRuntime;

	constructor(modelRuntime: ModelRuntime) {
		this.modelRuntime = modelRuntime;
	}

	invoke(
		request: ProviderInvocation<CompatibilityProviderContext, ModelsSimpleStreamOptions>,
	): AssistantMessageEventStream {
		return this.modelRuntime.streamSimple(request.context.nativeModel, request.context.context, request.options);
	}
}
