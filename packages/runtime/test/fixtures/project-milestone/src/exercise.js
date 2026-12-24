/**
 * Core learning flow exercise module.
 *
 * Implements an interactive multi-step exercise state machine with
 * progress tracking, step validation, and deterministic feedback.
 */

export const STEP_STATUSES = {
	LOCKED: "locked",
	AVAILABLE: "available",
	IN_PROGRESS: "in_progress",
	COMPLETED: "completed",
	FAILED: "failed",
};

/**
 * Creates an initial learning exercise instance.
 *
 * @param {Object} options
 * @param {string} options.id - Unique exercise identifier
 * @param {string} options.title - Human-readable title
 * @param {Array<{ id: string, title: string, validator: (input: unknown) => boolean }>} options.steps
 * @returns {Object} Learning exercise session
 */
export function createExercise({ id, title, steps = [] }) {
	if (!id || typeof id !== "string") {
		throw new TypeError("Exercise must have a non-empty string id.");
	}
	if (!title || typeof title !== "string") {
		throw new TypeError("Exercise must have a non-empty string title.");
	}
	if (!Array.isArray(steps) || steps.length === 0) {
		throw new RangeError("Exercise must include at least one step.");
	}

	const normalizedSteps = steps.map((step, index) => {
		if (!step.id || typeof step.id !== "string") {
			throw new TypeError(`Step at index ${index} must have a valid string id.`);
		}
		return {
			id: step.id,
			title: step.title ?? `Step ${index + 1}`,
			status: index === 0 ? STEP_STATUSES.AVAILABLE : STEP_STATUSES.LOCKED,
			completedAt: null,
			validator: typeof step.validator === "function" ? step.validator : () => true,
		};
	});

	let currentStepIndex = 0;
	let attempts = 0;

	return {
		id,
		title,
		get currentStep() {
			return normalizedSteps[currentStepIndex] ?? null;
		},
		get steps() {
			return normalizedSteps.map((s) => ({
				id: s.id,
				title: s.title,
				status: s.status,
				completedAt: s.completedAt,
			}));
		},
		get isComplete() {
			return normalizedSteps.every((s) => s.status === STEP_STATUSES.COMPLETED);
		},
		get attempts() {
			return attempts;
		},

		/**
		 * Submits a solution attempt for the current step.
		 *
		 * @param {unknown} answer
		 * @returns {{ success: boolean, message: string, nextStepId: string | null }}
		 */
		submitStep(answer) {
			const active = normalizedSteps[currentStepIndex];
			if (!active || active.status === STEP_STATUSES.COMPLETED) {
				return {
					success: false,
					message: "No active step pending completion.",
					nextStepId: null,
				};
			}

			attempts += 1;
			const isValid = Boolean(active.validator(answer));

			if (isValid) {
				active.status = STEP_STATUSES.COMPLETED;
				active.completedAt = new Date().toISOString();

				currentStepIndex += 1;
				const next = normalizedSteps[currentStepIndex];
				if (next) {
					next.status = STEP_STATUSES.AVAILABLE;
				}

				return {
					success: true,
					message: `Step '${active.id}' completed successfully.`,
					nextStepId: next ? next.id : null,
				};
			}

			active.status = STEP_STATUSES.FAILED;
			return {
				success: false,
				message: `Validation failed for step '${active.id}'.`,
				nextStepId: active.id,
			};
		},

		/**
		 * Resets the active step back to available after failure.
		 */
		retryCurrentStep() {
			const active = normalizedSteps[currentStepIndex];
			if (active && active.status === STEP_STATUSES.FAILED) {
				active.status = STEP_STATUSES.AVAILABLE;
				return true;
			}
			return false;
		},
	};
}
