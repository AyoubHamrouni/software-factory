import { describe, expect, it } from "vitest";
import { getRuntimeUserAgent } from "../src/utils/runtime-user-agent.ts";

describe("getRuntimeUserAgent", () => {
	it("formats the Engineering Runtime user agent", () => {
		const runtime = process.versions.bun ? `bun/${process.versions.bun}` : `node/${process.version}`;
		const userAgent = getRuntimeUserAgent("1.2.3");

		expect(userAgent).toBe(`engineering-runtime/1.2.3 (${process.platform}; ${runtime}; ${process.arch})`);
		expect(userAgent).toMatch(/^engineering-runtime\/[^\s()]+ \([^;()]+;\s*[^;()]+;\s*[^()]+\)$/);
	});
});
