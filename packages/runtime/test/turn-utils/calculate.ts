import type { Usage } from "@engineering-runtime/providers";
import { type Static, Type } from "typebox";
import type { RuntimeTool, RuntimeToolResult } from "../../src/turn/types.ts";

export interface CalculateResult extends RuntimeToolResult<undefined> {
	content: Array<{ type: "text"; text: string }>;
	details: undefined;
}

export function calculate(expression: string): CalculateResult {
	try {
		const result = new Function(`return ${expression}`)();
		return { content: [{ type: "text", text: `${expression} = ${result}` }], details: undefined };
	} catch (e: any) {
		throw new Error(e.message || String(e));
	}
}

const calculateSchema = Type.Object({
	expression: Type.String({ description: "The mathematical expression to evaluate" }),
});

type CalculateParams = Static<typeof calculateSchema>;

export const calculateTool: RuntimeTool<typeof calculateSchema, undefined> = {
	label: "Calculator",
	name: "calculate",
	description: "Evaluate mathematical expressions",
	parameters: calculateSchema,
	execute: async (_toolCallId: string, args: CalculateParams) => {
		return calculate(args.expression);
	},
};

export function createCalculateToolWithUsage(usage: Usage): RuntimeTool<typeof calculateSchema, undefined> {
	return {
		...calculateTool,
		execute: async (_toolCallId: string, args: CalculateParams) => ({ ...calculate(args.expression), usage }),
	};
}
