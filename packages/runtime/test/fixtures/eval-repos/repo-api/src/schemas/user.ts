/**
 * User validation schema definitions for repo-api.
 * Pinned revision: rev-api-202
 */

export interface UserCreateInput {
	email: string;
	username: string;
	role: "admin" | "engineer" | "viewer";
}

export interface ValidationResult<T> {
	success: boolean;
	data?: T;
	errors?: string[];
}

export const userValidationSchema = {
	validate(input: unknown): ValidationResult<UserCreateInput> {
		if (!input || typeof input !== "object") {
			return { success: false, errors: ["Request body must be an object"] };
		}
		const record = input as Record<string, unknown>;
		const errors: string[] = [];

		if (typeof record.email !== "string" || !record.email.includes("@")) {
			errors.push("Field 'email' must be a valid email address");
		}
		if (typeof record.username !== "string" || record.username.trim().length < 3) {
			errors.push("Field 'username' must be at least 3 characters long");
		}
		if (!["admin", "engineer", "viewer"].includes(record.role as string)) {
			errors.push("Field 'role' must be one of: admin, engineer, viewer");
		}

		if (errors.length > 0) {
			return { success: false, errors };
		}

		return {
			success: true,
			data: {
				email: (record.email as string).trim().toLowerCase(),
				username: (record.username as string).trim(),
				role: record.role as UserCreateInput["role"],
			},
		};
	},
};
