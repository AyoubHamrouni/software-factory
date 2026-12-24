export interface NormalizedTaskIntake {
	objective: string;
	constraints: {
		repository: string;
		revision?: string;
		branch?: string;
		path?: string;
	};
	source: {
		system: "ci" | "github" | "api";
		eventId: string;
		eventType: string;
	};
	expectedEvidence: string[];
	priority?: "low" | "medium" | "high" | "urgent";
}

export interface DeliveryOutcome {
	taskId: string;
	status: "completed" | "failed" | "needs-approval";
	summary: string;
	evidenceLinks: Array<{ label: string; ref: string }>;
	metrics?: {
		wallTimeMs?: number;
		toolCalls?: number;
	};
}
