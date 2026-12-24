import { parentPort, workerData } from "node:worker_threads";
import { ProjectService } from "../../src/project/service.ts";

interface RaceWorkerData {
	databasePath: string;
	projectId: string;
	reservationId: string;
	upperBoundMinor: number;
	actor: string;
}

/**
 * Cross-connection budget race worker (Plan 09, slice 09.2 fix).
 *
 * Opens its OWN SqliteConnection to the shared database file (separate OS
 * thread + separate connection, so BEGIN IMMEDIATE lock contention is real)
 * and attempts one budget admission through the full service path. Posts a
 * plain-object result so no Error instance crosses the thread boundary.
 */
const data = workerData as RaceWorkerData;

const service = await ProjectService.open(data.databasePath);
try {
	const reservation = await service.reserveBudget({
		actor: data.actor,
		projectId: data.projectId,
		reservationId: data.reservationId,
		upperBoundMinor: data.upperBoundMinor,
	});
	parentPort?.postMessage({ ok: true, reservationId: reservation.reservationId });
} catch (error) {
	parentPort?.postMessage({
		ok: false,
		code: typeof error === "object" && error !== null && "code" in error ? String(error.code) : undefined,
		message: error instanceof Error ? error.message : String(error),
	});
} finally {
	service.close();
}
