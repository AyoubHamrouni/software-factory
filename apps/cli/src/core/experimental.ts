export function areExperimentalFeaturesEnabled(): boolean {
	return (process.env.ENGINEERING_RUNTIME_EXPERIMENTAL ?? process.env.PI_EXPERIMENTAL) === "1";
}
