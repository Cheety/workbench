import type { SQL } from "bun";
import { Secret } from "../config.ts";
import { registerEvents } from "../event-registry.ts";
import { registerJobs } from "../job-registry.ts";
import type { Logger } from "../logger.ts";
import {
	createOperationPipeline,
	type OperationPipeline,
} from "../operation-pipeline.ts";
import { registerOperations } from "../operation-registry.ts";

export function pipelineWithoutOperations(
	sql: SQL,
	logger: Logger,
): OperationPipeline {
	return createOperationPipeline({
		sql,
		registry: registerOperations([]),
		events: registerEvents({ active: [], notActive: [] }),
		now: () => new Date("2026-11-26T08:00:00.000Z"),
		newId: () => crypto.randomUUID(),
		newAuditEntryId: () => crypto.randomUUID(),
		newEventId: () => crypto.randomUUID(),
		eventsCommitted: () => {},
		jobs: registerJobs([]),
		newJobId: () => crypto.randomUUID(),
		jobsCommitted: () => {},
		random: () => 0.5,
		newApiToken: () => new Secret("wbt_unused-token"),
		newInvitationToken: () => new Secret("wbi_unused-token"),
		isInstanceAdmin: () => false,
		logger,
	});
}
