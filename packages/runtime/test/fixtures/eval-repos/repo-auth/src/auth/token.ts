/**
 * Token management and verification logic for repo-auth.
 * Pinned revision: rev-auth-101
 */

export interface TokenClaims {
	sub: string;
	roles: string[];
	exp: number;
	iss: string;
}

export function generateToken(claims: Omit<TokenClaims, "exp" | "iss">, secret: string, ttlSeconds = 3600): string {
	const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
	const payload: TokenClaims = {
		...claims,
		iss: "auth.service.internal",
		exp: Math.floor(Date.now() / 1000) + ttlSeconds,
	};
	const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
	return `${header}.${body}.${Buffer.from(secret).toString("base64url")}`;
}

export function verifyToken(token: string, secret: string): TokenClaims {
	if (!token || typeof token !== "string") {
		throw new Error("Token must be a non-empty string");
	}
	const parts = token.split(".");
	if (parts.length !== 3) {
		throw new Error("Malformed token format");
	}
	const [, bodyB64, signature] = parts;
	const expectedSig = Buffer.from(secret).toString("base64url");
	if (signature !== expectedSig) {
		throw new Error("Invalid token signature");
	}
	const payload = JSON.parse(Buffer.from(bodyB64, "base64url").toString("utf-8")) as TokenClaims;
	const now = Math.floor(Date.now() / 1000);
	if (payload.exp <= now) {
		throw new Error("Token expired");
	}
	return payload;
}
