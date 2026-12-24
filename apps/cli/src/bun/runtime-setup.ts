import { bedrockProviderModule } from "@engineering-runtime/providers/bedrock-provider";
import { registerBunOAuthFlows } from "@engineering-runtime/providers/bun-oauth";
import { setBedrockProviderModule } from "@engineering-runtime/providers/compat";
import { APP_NAME } from "../config.ts";

process.title = APP_NAME;
process.emitWarning = (() => {}) as typeof process.emitWarning;
registerBunOAuthFlows();
setBedrockProviderModule(bedrockProviderModule);
