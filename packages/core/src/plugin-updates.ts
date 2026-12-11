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
import { type PluginId, pluginIdParts } from "./plugin-id.ts";
import {
	type ConfirmedInstallation,
	confirmedInstallation,
	confirmedOffer,
	downloaded,
	installableDescriptionOf,
	missingRequirementsOf,
	requirement,
	sourceMoved,
} from "./plugin-installation.ts";
import {
	checkForUpdatesErrors,
	updatePluginErrors,
} from "./plugin-problems.ts";
import {
	findSourceTokens,
	offeredOf,
	SOURCE_FAILURE_CODES,
	sourceNotFound,
	sourceTokenOf,
	unopenableTokenDetail,
} from "./plugin-sources.ts";
import { findAvailableUpdates } from "./plugin-update-offers.ts";
import { quote } from "./quote.ts";
import { waitForMigrationLock } from "./schema-migrations.ts";
import {
	findInstanceSecretReadings,
	type InstanceSecretReading,
} from "./secrets.ts";
import type { SecretsKey } from "./secrets-key.ts";
import type {
	FetchedSource,
	SourcePluginOffer,
	SourcesClient,
	SourceToken,
} from "./sources-client.ts";
import { notifyInstalledPluginsChanged } from "./started-plugins.ts";

export type SourceReading = {
	readonly sources: SourcesClient;
	readonly secretsKey: SecretsKey;
};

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

type ReadableSource = SourceRow & { readonly token: SourceToken | null };

const storedSourceRow = sourceRow.extend({
	token_secret: z.string().nullable(),
});

const sourceFailure = z.object({ code: z.string(), detail: z.string() });

type SourceFailure = z.infer<typeof sourceFailure>;

export const checkedSources = z.object({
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

export const updatedPlugin = z.object({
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
	token_secret: z.string().nullable(),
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

type StoredSource = SourceRow & {
	readonly token:
		| { readonly kind: "none" }
		| { readonly kind: "opened"; readonly token: SourceToken }
		| { readonly kind: "unopenable" };
};

function tokenOf(
	url: string,
	reading: InstanceSecretReading | undefined,
): StoredSource["token"] {
	if (reading === undefined) return { kind: "none" };
	if (reading.kind === "unopenable") return reading;
	return {
		kind: "opened",
		token: sourceTokenOf(url, reading.secret),
	};
}

async function sourcesOf(
	sql: Sql,
	secretsKey: SecretsKey,
): Promise<readonly StoredSource[]> {
	const rows = z
		.array(storedSourceRow)
		.parse(
			await sql`SELECT id, publisher, url, token_secret FROM core.plugin_sources ORDER BY publisher`,
		);
	const secrets = await findInstanceSecretReadings(
		sql,
		secretsKey,
		rows.flatMap(({ token_secret }) =>
			token_secret === null ? [] : [token_secret],
		),
	);
	return rows.map(({ token_secret, ...source }) => ({
		...source,
		token: tokenOf(
			source.url,
			token_secret === null ? undefined : secrets.get(token_secret),
		),
	}));
}

function checkStoredOf(
	sources: SourcesClient,
	{ token, ...source }: StoredSource,
): Promise<SourceCheck> {
	switch (token.kind) {
		case "none":
			return checkOf(sources, { ...source, token: null });
		case "opened":
			return checkOf(sources, { ...source, token: token.token });
		case "unopenable":
			return Promise.resolve({
				source,
				outcome: {
					kind: "failed",
					failure: {
						code: SOURCE_FAILURE_CODES.not_served,
						detail: unopenableTokenDetail(source.url),
					},
				},
			});
	}
}

async function checkOf(
	sources: SourcesClient,
	{ token, ...source }: ReadableSource,
): Promise<SourceCheck> {
	const outcome = await sources.fetchSource(new URL(source.url), token);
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
	{ sources, secretsKey }: SourceReading,
): Promise<readonly SourceCheck[]> {
	return Promise.all(
		(await sourcesOf(sql, secretsKey)).map((source) =>
			checkStoredOf(sources, source),
		),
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
	{ sources, secretsKey }: SourceReading,
	{ ms, setTimer }: HookTimeout,
): Promise<readonly SourceCheck[]> {
	const rows = await sourcesOf(sql, secretsKey);
	const deadlineMs = Math.floor(ms * CHECK_FETCH_SHARE_OF_ATTEMPT);
	const expired = Promise.withResolvers<void>();
	const cancel = setTimer(() => expired.resolve(), deadlineMs);
	try {
		return await Promise.all(
			rows.map((source) =>
				Promise.race([
					checkStoredOf(sources, source),
					expired.promise.then(() =>
						notCheckedWithin(
							{ id: source.id, publisher: source.publisher, url: source.url },
							deadlineMs,
						),
					),
				]),
			),
		);
	} finally {
		cancel();
	}
}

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
	errors: checkForUpdatesErrors,
	auditSubject: () => NO_AUDIT_SUBJECT,
	prepare: (_input, ctx) => fetchSources(ctx.sql, ctx),
	execute: (_input, ctx, checks) => storeChecks(ctx.sql, checks, ctx.now()),
});

export function checkForUpdatesJob(
	reading: SourceReading,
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
				await fetchSourcesWithin(ctx.sql, reading, attemptTimeout),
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

function notNewer(plugin: PluginId, version: string, installed: string) {
	return new OperationError(
		"conflict",
		"plugin_update_not_newer",
		`the version ${version} of ${quote(plugin)} is not newer than the installed ${installed}`,
	);
}

function installationChanged(plugin: PluginId): OperationError {
	return new OperationError(
		"conflict",
		"plugin_installation_changed",
		`the plugin ${quote(plugin)} was updated or reinstalled while the artifact was fetched; confirm the update again`,
	);
}

export async function failOnBrokenDependents(
	sql: Sql,
	attempted: AttemptedPlugins,
	plugin: PluginId,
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
	plugin: PluginId,
): Promise<{
	version: string;
	sourceId: string;
	url: string;
	token: SourceToken | null;
}> {
	const { publisher, name } = pluginIdParts(plugin);
	const [installed] = z
		.array(installedRow)
		.max(1)
		.parse(
			await ctx.sql`
				SELECT plugins.version, plugins.source_id, plugin_sources.url, plugin_sources.token_secret
				FROM core.plugins
				LEFT JOIN core.plugin_sources ON plugin_sources.id = plugins.source_id
				WHERE plugins.publisher = ${publisher} AND plugins.name = ${name}`,
		);
	if (installed === undefined) throw pluginNotInstalled(plugin);
	if (installed.source_id === null || installed.url === null)
		throw sourceNotFound(publisher);
	const tokens = await findSourceTokens(ctx.sql, ctx.secretsKey, [
		{ url: installed.url, tokenSecret: installed.token_secret },
	]);
	return {
		version: installed.version,
		sourceId: installed.source_id,
		url: installed.url,
		token: tokens.get(installed.url) ?? null,
	};
}

export function updatePluginOperationOf(
	attempted: AttemptedPlugins,
	workbenchVersion: string,
) {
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
		errors: updatePluginErrors,
		auditSubject: updateAudit,
		prepare: async (input, ctx) => {
			const installed = await installedFromSource(ctx, input.plugin);
			if (Bun.semver.order(input.version, installed.version) <= 0)
				throw notNewer(input.plugin, input.version, installed.version);
			const outcome = await checkOf(ctx.sources, {
				id: installed.sourceId,
				publisher: pluginIdParts(input.plugin).publisher,
				url: installed.url,
				token: installed.token,
			});
			if (outcome.outcome.kind === "failed")
				throw new OperationError(
					"rejected",
					outcome.outcome.failure.code,
					outcome.outcome.failure.detail,
				);
			const offers = outcome.outcome.fetched.plugins;
			const offer = confirmedOffer(offers, input);
			const bytes = await downloaded(ctx, offer, installed.token);
			return {
				installedVersion: installed.version,
				sourceId: installed.sourceId,
				sourceUrl: installed.url,
				bytes,
				requires:
					(await installableDescriptionOf(bytes, offer, workbenchVersion))
						.requires ?? {},
				offers,
			};
		},
		execute: async (input, ctx, checked) => {
			await waitForMigrationLock(ctx.sql);
			await ctx.sql`LOCK TABLE core.plugins IN SHARE ROW EXCLUSIVE MODE`;
			const { publisher, name } = pluginIdParts(input.plugin);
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
			await notifyInstalledPluginsChanged(ctx.sql);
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
