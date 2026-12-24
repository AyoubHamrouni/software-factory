import assert from "node:assert/strict";
import test from "node:test";
import { STEP_STATUSES, createExercise } from "../src/exercise.js";

test("createExercise initializes steps with first step available", () => {
	const exercise = createExercise({
		id: "ex-1",
		title: "State Machine Basics",
		steps: [
			{ id: "step-1", title: "Initialize" },
			{ id: "step-2", title: "Transition" },
		],
	});

	assert.equal(exercise.id, "ex-1");
	assert.equal(exercise.title, "State Machine Basics");
	assert.equal(exercise.isComplete, false);
	assert.equal(exercise.currentStep.id, "step-1");
	assert.equal(exercise.currentStep.status, STEP_STATUSES.AVAILABLE);
	assert.equal(exercise.steps[1].status, STEP_STATUSES.LOCKED);
});

test("submitStep advances progress on valid answer", () => {
	const exercise = createExercise({
		id: "ex-2",
		title: "Math Exercise",
		steps: [
			{ id: "q1", title: "2 + 2", validator: (v) => v === 4 },
			{ id: "q2", title: "3 * 3", validator: (v) => v === 9 },
		],
	});

	const res1 = exercise.submitStep(4);
	assert.equal(res1.success, true);
	assert.equal(res1.nextStepId, "q2");
	assert.equal(exercise.steps[0].status, STEP_STATUSES.COMPLETED);
	assert.equal(exercise.currentStep.id, "q2");
	assert.equal(exercise.isComplete, false);

	const res2 = exercise.submitStep(9);
	assert.equal(res2.success, true);
	assert.equal(res2.nextStepId, null);
	assert.equal(exercise.isComplete, true);
	assert.equal(exercise.currentStep, null);
});

test("submitStep handles failed validations and retries", () => {
	const exercise = createExercise({
		id: "ex-3",
		title: "Strict validation",
		steps: [{ id: "q1", title: "Must be positive", validator: (v) => typeof v === "number" && v > 0 }],
	});

	const failRes = exercise.submitStep(-5);
	assert.equal(failRes.success, false);
	assert.equal(exercise.steps[0].status, STEP_STATUSES.FAILED);
	assert.equal(exercise.isComplete, false);

	const retrySuccess = exercise.retryCurrentStep();
	assert.equal(retrySuccess, true);
	assert.equal(exercise.steps[0].status, STEP_STATUSES.AVAILABLE);

	const passRes = exercise.submitStep(10);
	assert.equal(passRes.success, true);
	assert.equal(exercise.isComplete, true);
	assert.equal(exercise.attempts, 2);
});
