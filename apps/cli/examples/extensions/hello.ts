/**
 * Hello Tool - Minimal custom tool example
 */

import { defineTool, type ExtensionAPI } from "@engineering-runtime/cli";
import { Type } from "@engineering-runtime/providers";

const helloTool = defineTool({
	name: "hello",
	label: "Hello",
	description: "A simple greeting tool",
	parameters: Type.Object({
		name: Type.String({ description: "Name to greet" }),
	}),

	async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
		return {
			content: [{ type: "text", text: `Hello, ${params.name}!` }],
			details: { greeted: params.name },
		};
	},
});

export default function (runtime: ExtensionAPI) {
	runtime.registerTool(helloTool);
}
