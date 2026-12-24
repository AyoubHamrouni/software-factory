import { randomUUID } from "node:crypto";
import { redactSecrets } from "./redaction.ts";

export interface RuntimeEvent {
	id: string;
	cursor: string;
	type: string;
	timestamp: string;
	orgId?: string;
	taskId?: string;
	actorId?: string;
	payload: Record<string, unknown>;
}

export interface GetEventsOptions {
	cursor?: string;
	limit?: number;
	orgId?: string;
	taskId?: string;
	type?: string;
}

export interface EventStreamPage {
	events: RuntimeEvent[];
	nextCursor: string | null;
	hasMore: boolean;
	totalEvents: number;
}

export class EventStreamManager {
	private readonly events: RuntimeEvent[] = [];
	private nextSequence = 1;
	private readonly listeners = new Set<(event: RuntimeEvent) => void>();

	private formatCursor(seq: number): string {
		return `c_${seq.toString().padStart(8, "0")}`;
	}

	private parseCursor(cursor: string): number {
		if (cursor.startsWith("c_")) {
			const num = Number.parseInt(cursor.slice(2), 10);
			return Number.isNaN(num) ? 0 : num;
		}
		const num = Number.parseInt(cursor, 10);
		return Number.isNaN(num) ? 0 : num;
	}

	publishEvent(input: {
		type: string;
		payload?: Record<string, unknown>;
		orgId?: string;
		taskId?: string;
		actorId?: string;
	}): RuntimeEvent {
		const seq = this.nextSequence++;
		const cursor = this.formatCursor(seq);
		const event: RuntimeEvent = {
			id: `evt-${randomUUID()}`,
			cursor,
			type: input.type,
			timestamp: new Date().toISOString(),
			orgId: input.orgId,
			taskId: input.taskId,
			actorId: input.actorId,
			payload: redactSecrets(input.payload ?? {}),
		};

		this.events.push(event);

		// Notify active listeners
		for (const listener of this.listeners) {
			try {
				listener(event);
			} catch {
				// Prevent subscriber error from disrupting event emission
			}
		}

		return event;
	}

	getEvents(options: GetEventsOptions = {}): EventStreamPage {
		const limit = Math.max(1, Math.min(options.limit ?? 50, 500));
		const afterSeq = options.cursor ? this.parseCursor(options.cursor) : 0;

		const matching = this.events.filter((evt) => {
			const evtSeq = this.parseCursor(evt.cursor);
			if (evtSeq <= afterSeq) return false;
			if (options.orgId && evt.orgId !== options.orgId) return false;
			if (options.taskId && evt.taskId !== options.taskId) return false;
			if (options.type && evt.type !== options.type) return false;
			return true;
		});

		const paged = matching.slice(0, limit);
		const hasMore = matching.length > limit;
		const nextCursor = paged.length > 0 ? paged[paged.length - 1].cursor : null;

		return {
			events: paged,
			nextCursor,
			hasMore,
			totalEvents: this.events.length,
		};
	}

	subscribe(listener: (event: RuntimeEvent) => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	clear(): void {
		this.events.length = 0;
		this.nextSequence = 1;
	}
}
