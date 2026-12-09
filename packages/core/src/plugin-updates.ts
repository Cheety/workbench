import {
	type CronJobDefinition,
	defineCronJob,
	OperationError,
	type Sql,
} from "@workbench/sdk";
import { z } from "zod";
import { type AuditSubject, NO_AUDIT_SUBJECT } from "./audit-subject.ts";
import type { HookTimeout } from "./hook-timeout.ts";
import type { Logger } from "./logger.ts";
import {
	defineInstanceOperation,
	type PreparationContext,
} from "./operation-registry.ts";
import { CORE_OWNER_NAME } from "./owner.ts";
import {
	type AttemptedPlugins,
	activeRequirementsOn,
	pluginManage,
	pluginNotInstalled,
} from "./plugin-administration.ts";
import { pluginId, pluginIdParts } from "./plugin-id.ts";
import {
	type ConfirmedInstallation,
	confirmedInstallation,
	confirmedOffer,
	downloaded,
	missingRequirementsOf,
	requirement,
	requirementsIn,
	sourceMoved,
} from "./plugin-installation.ts";
import {
	offeredOf,
	SOURCE_FAILURE_CODES,
	sourceNotFound,
} from "./plugin-sources.ts";
import { findAvailableUpdates } from "./plugin-update-offers.ts";
import { quote } from "./quote.ts";
import { waitForMigrationLock } from "./schema-migrations.ts";
import type {
	FetchedSource,
	SourcePluginOffer,
	SourcesClient,
} from "./sources-client.ts";

const CHECK_JOB_NAME = "checkForUpdates";

const CHECK_SCHEDULE = "0 4 * * *";

const CHECK_MAX_ATTEMPTS = 3;

const CHECK_FETCH_SHARE_OF_ATTEMPT = 0.5;

const sourceRow = z.object({
	id: z.string(),
	publisher: z.string(),
	url: z.string(),
});

type SourceRow = z.infer<typeof sourceRow>;

const sourceFailure = z.object({ code: z.string(), detail: z.string() });

type SourceFailure = z.infer<typeof sourceFailure>;

const checkedSources = z.object({
	sources: z.array(
		z.object({
			publisher: z.string(),
			url: z.string(),
			failure: sourceFailure.nullable(),
		}),
	),
	updates: z.array(
		z.object({
			plugin: z.string(),
			installedVersion: z.string(),
			version: z.string(),
			digest: z.string(),
		}),
	),
});

type CheckedSources = z.infer<typeof checkedSources>;

type SourceCheck = {
	readonly source: SourceRow;
	readonly outcome:
		| { readonly kind: "fetched"; readonly fetched: FetchedSource }
		| { readonly kind: "failed"; readonly failure: SourceFailure };
};

const updatedPlugin = z.object({
	plugin: z.string(),
	version: z.string(),
	digest: z.string(),
	replacedVersion: z.string(),
	source: z.object({ publisher: z.string(), url: z.string() }),
	missingRequirements: z.array(requirement),
});

type UpdatedPlugin = z.infer<typeof updatedPlugin>;

const installedRow = z.object({
	version: z.string(),
	source_id: z.string().nullable(),
	url: z.string().nullable(),
});

type CheckedUpdate = {
	readonly installedVersion: string;
	readonly sourceId: string;
	readonly sourceUrl: string;
	readonly bytes: Uint8Array;
	readonly requires: Readonly<Record<string, string>>;
	readonly offers: readonly SourcePluginOffer[];
};

const updateAudit = (
	_input: unknown,
	{ plugin, version, digest, source }: UpdatedPlugin,
): AuditSubject => ({
	...NO_AUDIT_SUBJECT,
	plugin: { plugin, version, digest },
	source,
});

async function sourcesOf(sql: Sql): Promise<readonly SourceRow[]> {
	return z
		.array(sourceRow)
		.parse(
			await sql`SELECT id, publisher, url FROM core.plugin_sources ORDER BY publisher`,
		);
}

async function checkOf(
	sources: SourcesClient,
	source: SourceRow,
): Promise<SourceCheck> {
	const outcome = await sources.fetchSource(new URL(source.url));
	if (outcome.kind === "failed")
		return {
			source,
			outcome: {
				kind: "failed",
				failure: {
					code: SOURCE_FAILURE_CODES[outcome.reason],
					detail: outcome.detail,
				},
			},
		};
	if (outcome.source.publisher !== source.publisher)
		return {
			source,
			outcome: {
				kind: "failed",
				failure: {
					code: "source_publisher_changed",
					detail: `the source at ${source.url} names the publisher ${quote(outcome.source.publisher)}, not ${quote(source.publisher)}`,
				},
			},
		};
	return { source, outcome: { kind: "fetched", fetched: outcome.source } };
}

async function fetchSources(
	sql: Sql,
	sources: SourcesClient,
): Promise<readonly SourceCheck[]> {
	return Promise.all(
		(await sourcesOf(sql)).map((source) => checkOf(sources, source)),
	);
}

function notCheckedWithin(source: SourceRow, deadlineMs: number): SourceCheck {
	return {
		source,
		outcome: {
			kind: "failed",
			failure: {
				code: SOURCE_FAILURE_CODES.timed_out,
				detail: `the source at ${source.url} did not answer within the ${deadlineMs} ms an attempt of the daily check leaves it`,
			},
		},
	};
}

async function fetchSourcesWithin(
	sql: Sql,
	sources: SourcesClient,
	{ ms, setTimer }: HookTimeout,
): Promise<readonly SourceCheck[]> {
	const rows = await sourcesOf(sql);
	const deadlineMs = Math.floor(ms * CHECK_FETCH_SHARE_OF_ATTEMPT);
	const expired = Promise.withResolvers<void>();
	const cancel = setTimer(() => expired.resolve(), deadlineMs);
	try {
		return await Promise.all(
			rows.map((source) =>
				Promise.race([
					checkOf(sources, source),
					expired.promise.then(() => notCheckedWithin(source, deadlineMs)),
				]),
			),
		);
	} finally {
		cancel();
	}
}

/**
 * Stores what each fetched source offers, unless its URL changed meanwhile,
 * and names the updates the stored offers now hold.
 */
async function storeChecks(
	sql: Sql,
	checks: readonly SourceCheck[],
	now: Date,
): Promise<CheckedSources> {
	for (const { source, outcome } of checks)
		if (outcome.kind === "fetched")
			await sql`
				UPDATE core.plugin_sources
				SET offered = ${offeredOf(outcome.fetched)}::text::jsonb, fetched_at = ${now}
				WHERE id = ${source.id} AND url = ${source.url}`;
	return {
		sources: checks.map(({ source, outcome }) => ({
			publisher: source.publisher,
			url: source.url,
			failure:
				outcome.kind === "failed"
					? {
							code: `${CORE_OWNER_NAME}.${outcome.failure.code}`,
							detail: outcome.failure.detail,
						}
					: null,
		})),
		updates: [...(await findAvailableUpdates(sql))],
	};
}

export const checkForUpdatesOperation = defineInstanceOperation<
	Record<string, never>,
	CheckedSources,
	readonly SourceCheck[]
>({
	name: "checkForUpdates",
	kind: "mutation",
	right: pluginManage.name,
	input: z.object({}).strict(),
	output: checkedSources,
	auditSubject: () => NO_AUDIT_SUBJECT,
	prepare: (_input, ctx) => fetchSources(ctx.sql, ctx.sources),
	execute: (_input, ctx, checks) => storeChecks(ctx.sql, checks, ctx.now()),
});

/**
 * The daily check of all sources. It fetches inside the transaction of its
 * attempt and gives the sources half of `attemptTimeout`; a source that has
 * not answered by then counts as timed out and keeps its last offer, while
 * the offers of the others are stored (ADR-0072).
 */
export function checkForUpdatesJob(
	sources: SourcesClient,
	attemptTimeout: HookTimeout,
	logger: Logger,
): CronJobDefinition {
	return defineCronJob({
		name: CHECK_JOB_NAME,
		schedule: CHECK_SCHEDULE,
		maxAttempts: CHECK_MAX_ATTEMPTS,
		run: async (_job, ctx) => {
			const checked = await storeChecks(
				ctx.sql,
				await fetchSourcesWithin(ctx.sql, sources, attemptTimeout),
				ctx.now(),
			);
			for (const { publisher, url, failure } of checked.sources)
				if (failure !== null)
					logger.warn("source not checked", {
						publisher,
						url,
						code: failure.code,
						detail: failure.detail,
					});
			logger.info("plugin updates checked", {
				sources: checked.sources.length,
				updates: checked.updates.map(({ plugin, version }) => ({
					plugin,
					version,
				})),
			});
		},
	});
}

function notNewer(plugin: string, version: string, installed: string) {
	return new OperationError(
		"conflict",
		"plugin_update_not_newer",
		`the version ${version} of ${quote(plugin)} is not newer than the installed ${installed}`,
	);
}

function installationChanged(plugin: string): OperationError {
	return new OperationError(
		"conflict",
		"plugin_installation_changed",
		`the plugin ${quote(plugin)} was updated or reinstalled while the artifact was fetched; confirm the update again`,
	);
}

async function failOnBrokenDependents(
	sql: Sql,
	attempted: AttemptedPlugins,
	plugin: string,
	version: string,
): Promise<void> {
	const broken = (
		await activeRequirementsOn(sql, plugin, attempted.loaded)
	).filter(({ range }) => !Bun.semver.satisfies(version, range));
	if (broken.length > 0)
		throw new OperationError(
			"conflict",
			"plugin_required",
			`the plugin ${quote(plugin)} stays in its installed version while the active plugins ${broken.map(({ plugin: requiring, range }) => `${quote(requiring)} (${range})`).join(", ")} require it in a range ${version} does not satisfy; deactivate them first`,
		);
}

async function installedFromSource(
	ctx: PreparationContext,
	plugin: string,
): Promise<{ version: string; sourceId: string; url: string }> {
	const { publisher, name } = pluginIdParts(pluginId(plugin));
	const [installed] = z
		.array(installedRow)
		.max(1)
		.parse(
			await ctx.sql`
				SELECT plugins.version, plugins.source_id, plugin_sources.url
				FROM core.plugins
				LEFT JOIN core.plugin_sources ON plugin_sources.id = plugins.source_id
				WHERE plugins.publisher = ${publisher} AND plugins.name = ${name}`,
		);
	if (installed === undefined) throw pluginNotInstalled(plugin);
	if (installed.source_id === null || installed.url === null)
		throw sourceNotFound(publisher);
	return {
		version: installed.version,
		sourceId: installed.source_id,
		url: installed.url,
	};
}

export function updatePluginOperationOf(attempted: AttemptedPlugins) {
	return defineInstanceOperation<
		ConfirmedInstallation,
		UpdatedPlugin,
		CheckedUpdate
	>({
		name: "updatePlugin",
		kind: "mutation",
		right: pluginManage.name,
		input: confirmedInstallation,
		output: updatedPlugin,
		auditSubject: updateAudit,
		prepare: async (input, ctx) => {
			const installed = await installedFromSource(ctx, input.plugin);
			if (Bun.semver.order(input.version, installed.version) <= 0)
				throw notNewer(input.plugin, input.version, installed.version);
			const outcome = await checkOf(ctx.sources, {
				id: installed.sourceId,
				publisher: pluginIdParts(pluginId(input.plugin)).publisher,
				url: installed.url,
			});
			if (outcome.outcome.kind === "failed")
				throw new OperationError(
					"rejected",
					outcome.outcome.failure.code,
					outcome.outcome.failure.detail,
				);
			const offers = outcome.outcome.fetched.plugins;
			const offer = confirmedOffer(offers, input);
			const bytes = await downloaded(ctx, offer);
			return {
				installedVersion: installed.version,
				sourceId: installed.sourceId,
				sourceUrl: installed.url,
				bytes,
				requires: requirementsIn(bytes, offer),
				offers,
			};
		},
		execute: async (input, ctx, checked) => {
			await waitForMigrationLock(ctx.sql);
			await ctx.sql`LOCK TABLE core.plugins IN SHARE ROW EXCLUSIVE MODE`;
			const { publisher, name } = pluginIdParts(pluginId(input.plugin));
			const [source] = z
				.array(sourceRow)
				.max(1)
				.parse(
					await ctx.sql`
						SELECT id, publisher, url FROM core.plugin_sources
						WHERE id = ${checked.sourceId}
						FOR SHARE`,
				);
			if (source === undefined) throw sourceNotFound(publisher);
			if (source.url !== checked.sourceUrl)
				throw sourceMoved(input.plugin, {
					fetched: checked.sourceUrl,
					current: source.url,
				});
			await failOnBrokenDependents(
				ctx.sql,
				attempted,
				input.plugin,
				input.version,
			);
			const missingRequirements = await missingRequirementsOf(
				ctx.sql,
				checked.requires,
				checked.offers,
			);
			const [updated] = await ctx.sql`
				UPDATE core.plugins
				SET version = ${input.version},
					digest = ${input.digest},
					artifact = ${checked.bytes},
					replaced_version = COALESCE(replaced_version, version),
					replaced_digest = COALESCE(replaced_digest, digest),
					replaced_artifact = COALESCE(replaced_artifact, artifact)
				WHERE publisher = ${publisher} AND name = ${name}
					AND version = ${checked.installedVersion}
					AND source_id = ${source.id}
				RETURNING 1`;
			if (updated === undefined) throw installationChanged(input.plugin);
			return {
				plugin: input.plugin,
				version: input.version,
				digest: input.digest,
				replacedVersion: checked.installedVersion,
				source: { publisher, url: source.url },
				missingRequirements: [...missingRequirements],
			};
		},
	});
}
