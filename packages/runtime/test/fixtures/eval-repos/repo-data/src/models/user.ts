/**
 * User database model definition for repo-data.
 * Pinned revision: rev-data-303
 */

export interface UserModel {
	id: string;
	username: string;
	email: string;
	role: string;
	isActive: boolean;
	createdAt: string;
	updatedAt: string;
}

export class UserModelRepository {
	private readonly tableName = "users";

	public getTableName(): string {
		return this.tableName;
	}

	public toRecord(model: UserModel): Record<string, unknown> {
		return {
			id: model.id,
			username: model.username,
			email: model.email,
			role: model.role,
			is_active: model.isActive ? 1 : 0,
			created_at: model.createdAt,
			updated_at: model.updatedAt,
		};
	}

	public fromRecord(record: Record<string, unknown>): UserModel {
		return {
			id: String(record.id),
			username: String(record.username),
			email: String(record.email),
			role: String(record.role),
			isActive: Boolean(record.is_active),
			createdAt: String(record.created_at),
			updatedAt: String(record.updated_at),
		};
	}
}
