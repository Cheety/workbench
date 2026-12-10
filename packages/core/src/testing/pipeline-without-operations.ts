import type { SQL } from "bun";
import { Secret } from "../config.ts";
import { NO_CONTRIBUTIONS } from "../contribution-registry.ts";
import { registerEvents } from "../event-registry.ts";
import { setSystemTimer } from "../hook-timeout.ts";
import { registerJobs } from "../job-registry.ts";
import type { Logger } from "../logger.ts";
import {
	createOperationPipeline,
	type OperationPipeline,
} from "../operation-pipeline.ts";
import { registerOperations } from "../operation-registry.ts";
import { NO_SERVICES } from "../service-registry.ts";
import { NO_SETTINGS } from "../settings.ts";
import { OFFLINE_SOURCES } from "./fake-source.ts";
import { testSecretsKey } from "./secrets-key.ts";

export type PipelineWithoutOperationsSources = {
	readonly sql: SQL;
	readonly now: () => Date;
	readonly newId: () => string;
	readonly logger: Logger;
};

export function pipelineWithoutOperations({
	sql,
	now,
	newId,
	logger,
}: PipelineWithoutOperationsSources): OperationPipeline {
	return createOperationPipeline({
		sql,
		registry: registerOperations([]),
		settings: NO_SETTINGS,
		services: NO_SERVICES,
		contributions: NO_CONTRIBUTIONS,
		events: registerEvents({ active: [], notActive: [] }),
		now,
		newId,
		newAuditEntryId: newId,
		newEventId: newId,
		eventsCommitted: () => {},
		jobs: registerJobs([], []),
		newJobId: newId,
		jobsCommitted: () => {},
		restartRequested: () => {},
		random: () => 0.5,
		newApiToken: () => new Secret("wbt_unused-token"),
		newInvitationToken: () => new Secret("wbi_unused-token"),
		secretsKey: testSecretsKey(),
		sources: OFFLINE_SOURCES,
		execTimer: setSystemTimer,
		isInstanceAdmin: () => false,
		presenceIn: () => [],
		logger,
	});
}
