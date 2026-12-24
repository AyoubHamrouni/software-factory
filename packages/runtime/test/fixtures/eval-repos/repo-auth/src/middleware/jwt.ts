/**
 * JWT Authentication Middleware for repo-auth.
 * Pinned revision: rev-auth-101
 */

import { type TokenClaims, verifyToken } from "../auth/token.ts";

export interface AuthenticatedRequest {
	headers: Record<string, string | undefined>;
	user?: TokenClaims;
}

export function createJwtMiddleware(secret: string) {
	return (req: AuthenticatedRequest, next: () => void): void => {
		const authHeader = req.headers.authorization ?? req.headers.Authorization;
		if (!authHeader || !authHeader.startsWith("Bearer ")) {
			throw new Error("Missing or invalid Authorization header");
		}
		const token = authHeader.slice(7).trim();
		const claims = verifyToken(token, secret);
		req.user = claims;
		next();
	};
}
