/**
 * Field-level secret redaction and safe token logging.
 */

const SENSITIVE_KEY_PATTERN = /(?:password|secret|token|api[_-]?key|auth|credential|private[_-]?key)/i;

/**
 * Recursively redacts sensitive fields in objects, arrays, and primitives.
 */
export function redactSecrets<T>(input: T): T {
	if (input === null || input === undefined) {
		return input;
	}

	if (typeof input === "string") {
		return input as T;
	}

	if (Array.isArray(input)) {
		return input.map((item) => redactSecrets(item)) as unknown as T;
	}

	if (typeof input === "object") {
		const result: Record<string, unknown> = {};
		for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
			if (SENSITIVE_KEY_PATTERN.test(key)) {
				result[key] = "[REDACTED]";
			} else if (typeof value === "object" && value !== null) {
				result[key] = redactSecrets(value);
			} else {
				result[key] = value;
			}
		}
		return result as T;
	}

	return input;
}

/**
 * Sanitizes tokens for logging output, preserving prefix if long enough, else masked.
 */
export function redactToken(token: string): string {
	if (!token || typeof token !== "string") return "[EMPTY]";
	const trimmed = token.trim();
	if (trimmed.startsWith("Bearer ")) {
		const raw = trimmed.substring(7).trim();
		return `Bearer ${redactToken(raw)}`;
	}
	if (trimmed.length <= 8) {
		return "[REDACTED]";
	}
	return `${trimmed.substring(0, 4)}...[REDACTED]`;
}

/**
 * Redacts sensitive headers (like Authorization, Cookie, X-Api-Key).
 */
export function redactHeaders(headers: Record<string, unknown>): Record<string, unknown> {
	const sanitized: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(headers)) {
		const lowerKey = k.toLowerCase();
		if (
			lowerKey === "authorization" ||
			lowerKey === "cookie" ||
			lowerKey === "set-cookie" ||
			lowerKey.includes("key") ||
			lowerKey.includes("secret") ||
			lowerKey.includes("token")
		) {
			sanitized[k] = "[REDACTED]";
		} else {
			sanitized[k] = v;
		}
	}
	return sanitized;
}
