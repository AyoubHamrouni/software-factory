/**
 * User routes implementation for repo-api.
 * Pinned revision: rev-api-202
 */

import { type UserCreateInput, userValidationSchema } from "../schemas/user.ts";

export interface HttpResponse {
	status: number;
	body: unknown;
}

export class UserRoutes {
	private users: Map<string, UserCreateInput & { id: string }> = new Map();

	public handleCreateUser(body: unknown): HttpResponse {
		const validation = userValidationSchema.validate(body);
		if (!validation.success || !validation.data) {
			return {
				status: 400,
				body: { error: "Validation failed", details: validation.errors },
			};
		}
		const id = `usr-${Date.now()}`;
		const record = { id, ...validation.data };
		this.users.set(id, record);
		return {
			status: 201,
			body: record,
		};
	}

	public handleGetUser(id: string): HttpResponse {
		const user = this.users.get(id);
		if (!user) {
			return { status: 404, body: { error: "User not found" } };
		}
		return { status: 200, body: user };
	}
}
