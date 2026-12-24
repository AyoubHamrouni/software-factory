export type CompactionQueuedMessage = {
	text: string;
	mode: "steer" | "followUp";
};

export class MessageQueueManager {
	private compactionQueuedMessages: CompactionQueuedMessage[] = [];

	queueCompactionMessage(text: string, mode: "steer" | "followUp"): void {
		this.compactionQueuedMessages.push({ text, mode });
	}

	getCompactionQueuedMessages(): CompactionQueuedMessage[] {
		return [...this.compactionQueuedMessages];
	}

	clearCompactionQueue(): CompactionQueuedMessage[] {
		const messages = this.compactionQueuedMessages;
		this.compactionQueuedMessages = [];
		return messages;
	}
}
