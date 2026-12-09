import type { SQL } from "bun";
import { setSystemTimer } from "../hook-timeout.ts";
import { startPluginsWithServiceAccounts } from "../instance-start.ts";
import {
	type PluginPackage,
	type RunningPlugins,
	startPlugins,
} from "../kernel.ts";
import type { Logger } from "../logger.ts";
import { providePluginServiceAccounts } from "../plugin-service-accounts.ts";
import { type MigrationRunner, migrateSchemas } from "../schema-migrations.ts";
import type { SourcesClient } from "../sources-client.ts";
import { WORKBENCH_VERSION } from "../workbench-version.ts";
import { OFFLINE_SOURCES } from "./fake-source.ts";
import { testSecretsKey } from "./secrets-key.ts";

export type InstancePluginsStart = {
	readonly sql: SQL;
	readonly runner: MigrationRunner;
	readonly packages: readonly PluginPackage[];
	readonly now: () => Date;
	readonly newId: () => string;
	readonly sources?: SourcesClient;
	readonly workbenchVersion?: string | undefined;
	readonly logger: Logger;
};

const NOT_STOPPED = new AbortController().signal;

const HOOK_TIMEOUT_MS = 10_000;

export async function startInstancePlugins(
	start: InstancePluginsStart,
): Promise<RunningPlugins> {
	const { sql, runner, packages, now, newId, sources, logger } = start;
	const workbenchVersion = start.workbenchVersion ?? WORKBENCH_VERSION;
	const started = await startPluginsWithServiceAccounts(
		{
			startPlugins: () =>
				startPlugins({
					discover: async () => ({ packages, unreadable: [], rejected: [] }),
					enabledPlugins: packages.map((plugin) => plugin.pluginId),
					capabilityProviders: {},
					migrateSchemas: (schemas) =>
						migrateSchemas(runner, schemas, NOT_STOPPED),
					hookTimeout: { ms: HOOK_TIMEOUT_MS, setTimer: setSystemTimer },
					sources: sources ?? OFFLINE_SOURCES,
					secretsKey: testSecretsKey(),
					workbenchVersion,
					logger,
				}),
			providePluginServiceAccounts: (active) =>
				providePluginServiceAccounts(sql, active, { now, newId }),
		},
		NOT_STOPPED,
	);
	if (started.serviceAccounts === "not_provided") {
		await started.plugins.deactivate();
		throw started.error;
	}
	return started.plugins;
}
