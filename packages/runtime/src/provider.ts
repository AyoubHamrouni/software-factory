export interface RuntimeModelRef {
	provider: string;
	model: string;
}

export interface ProviderInvocation<TContext, TOptions = unknown> {
	taskId: string;
	runId: string;
	model: RuntimeModelRef;
	context: TContext;
	options?: TOptions;
}

/** Runtime-owned boundary. Compatibility adapters may retain native provider types as generic parameters. */
export interface ProviderAdapter<TContext, TOptions, TStream> {
	invoke(request: ProviderInvocation<TContext, TOptions>): TStream;
}
