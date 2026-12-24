/**
 * RFC 7807 Problem Details representation and error handling.
 */

export interface ProblemDetails {
	type: string;
	title: string;
	status: number;
	detail: string;
	instance: string;
	[key: string]: unknown;
}

export function createProblemDetails(
	status: number,
	title: string,
	detail: string,
	instance: string,
	typeUri?: string,
	extensions?: Record<string, unknown>,
): ProblemDetails {
	const defaultType = `https://engineering-runtime.dev/problems/${title
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-|-$/g, "")}`;

	return {
		type: typeUri ?? defaultType,
		title,
		status,
		detail,
		instance,
		...(extensions ?? {}),
	};
}

export class ProblemDetailsError extends Error {
	public readonly problem: ProblemDetails;
	public readonly statusCode: number;

	constructor(problem: ProblemDetails) {
		super(problem.detail || problem.title);
		this.name = "ProblemDetailsError";
		this.problem = problem;
		this.statusCode = problem.status;
	}
}

export function isProblemDetails(value: unknown): value is ProblemDetails {
	if (typeof value !== "object" || value === null) return false;
	const obj = value as Record<string, unknown>;
	return (
		typeof obj.type === "string" &&
		typeof obj.title === "string" &&
		typeof obj.status === "number" &&
		typeof obj.detail === "string" &&
		typeof obj.instance === "string"
	);
}
