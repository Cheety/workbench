import { OperationError, type Sql } from "@workbench/sdk";
import { z } from "zod";
import {
	InvalidArtifactError,
	type InvalidArtifactProblem,
	UnsafeArtifactError,
} from "./artifact-archive.ts";
import type { ArtifactDescription } from "./artifact-format.ts";
import { type AuditSubject, NO_AUDIT_SUBJECT } from "./audit-subject.ts";
import {
	defineInstanceOperation,
	type PreparationContext,
} from "./operation-registry.ts";
import { pluginManage } from "./plugin-administration.ts";
import { sha256Of, verifyArtifact } from "./plugin-artifacts.ts";
import {
	comparePluginIds,
	isPluginId,
	pluginId,
	pluginIdParts,
} from "./plugin-id.ts";
import { fetchedSource, sourceNotFound } from "./plugin-sources.ts";
import { quote } from "./quote.ts";
import type {
	ArtifactFailureReason,
	SourcePluginOffer,
} from "./sources-client.ts";
import { unmetWorkbenchRange } from "./workbench-version.ts";

const SHA256_PATTERN = /^[0-9a-f]{64}$/;

export const confirmedInstallation = z.object({
	plugin: z.string().refine(isPluginId, "Not a plugin ID"),
	version: z.string().min(1),
	digest: z.string().regex(SHA256_PATTERN),
	isFullAccessAcknowledged: z.literal(true),
});

export type ConfirmedInstallation = z.infer<typeof confirmedInstallation>;

export const requirement = z.object({ plugin: z.string(), range: z.string() });

type Requirement = z.infer<typeof requirement>;

const installedPlugin = z.object({
	plugin: z.string(),
	version: z.string(),
	digest: z.string(),
	source: z.object({ publisher: z.string(), url: z.string() }),
	missingRequirements: z.array(requirement),
});

type InstalledPlugin = z.infer<typeof installedPlugin>;

const versionRow = z.object({ plugin: z.string(), version: z.string() });

const offeredRow = z.object({
	offered: z.array(z.object({ id: z.string(), version: z.string() })),
});

const sourceRow = z.object({ id: z.string(), url: z.string() });

const DOWNLOAD_FAILURE_CODES: Readonly<Record<ArtifactFailureReason, string>> =
	{
		timed_out: "artifact_timed_out",
		server_error: "artifact_server_error",
		not_served: "artifact_not_served",
		too_large: "artifact_too_large",
		unreachable: "artifact_unreachable",
	};

const INVALID_ARTIFACT_CODES: Readonly<Record<InvalidArtifactProblem, string>> =
	{
		malformed: "artifact_invalid",
		name_mismatch: "artifact_name_mismatch",
		version_mismatch: "artifact_version_mismatch",
		catalog_invalid: "artifact_catalog_invalid",
	};

type CheckedArtifact = {
	readonly sourceUrl: string;
	readonly bytes: Uint8Array;
	readonly requires: Readonly<Record<string, string>>;
	readonly offers: readonly SourcePluginOffer[];
};

const installationAudit = (
	_input: unknown,
	{ plugin, version, digest, source }: InstalledPlugin,
): AuditSubject => ({
	...NO_AUDIT_SUBJECT,
	plugin: { plugin, version, digest },
	source,
});

async function sourceUrlOf(sql: Sql, publisher: string): Promise<string> {
	const [source] = z
		.array(sourceRow)
		.max(1)
		.parse(
			await sql`
				SELECT id, url FROM core.plugin_sources WHERE publisher = ${publisher}`,
		);
	if (source === undefined) throw sourceNotFound(publisher);
	return source.url;
}

export function confirmedOffer(
	offers: readonly SourcePluginOffer[],
	{ plugin, version, digest }: ConfirmedInstallation,
): SourcePluginOffer {
	const offered = offers.filter(({ id }) => id === plugin);
	if (offered.length === 0)
		throw new OperationError(
			"not_found",
			"plugin_not_offered",
			`the source of the publisher of ${quote(plugin)} does not offer it`,
		);
	const offer = offered.find((candidate) => candidate.version === version);
	if (offer === undefined)
		throw new OperationError(
			"conflict",
			"plugin_offer_changed",
			`the source no longer offers ${quote(plugin)} ${version} but ${offered.map((candidate) => candidate.version).join(", ")}; confirm the installation again`,
		);
	if (offer.artifact.sha256 !== digest)
		throw new OperationError(
			"conflict",
			"plugin_offer_changed",
			`the source now offers ${quote(plugin)} ${version} with the digest ${offer.artifact.sha256}, not the confirmed ${digest}; confirm the installation again`,
		);
	return offer;
}

export function sourceMoved(
	plugin: string,
	{ fetched, current }: { readonly fetched: string; readonly current: string },
): OperationError {
	return new OperationError(
		"conflict",
		"plugin_offer_changed",
		`the source of the publisher of ${quote(plugin)} moved from ${fetched} to ${current} while the artifact was fetched; confirm the installation again`,
	);
}

function alreadyInstalled(plugin: string): OperationError {
	return new OperationError(
		"conflict",
		"plugin_already_installed",
		`the plugin ${quote(plugin)} is already installed`,
	);
}

async function isInstalled(sql: Sql, plugin: string): Promise<boolean> {
	const { publisher, name } = pluginIdParts(pluginId(plugin));
	const [installed] = await sql`
		SELECT 1 FROM core.plugins WHERE publisher = ${publisher} AND name = ${name}`;
	return installed !== undefined;
}

export async function downloaded(
	ctx: PreparationContext,
	offer: SourcePluginOffer,
): Promise<Uint8Array> {
	const outcome = await ctx.sources.fetchArtifact(new URL(offer.artifact.url));
	if (outcome.kind === "failed")
		throw new OperationError(
			"rejected",
			DOWNLOAD_FAILURE_CODES[outcome.reason],
			outcome.detail,
		);
	const digest = sha256Of(outcome.bytes);
	if (digest !== offer.artifact.sha256)
		throw new OperationError(
			"rejected",
			"artifact_digest_mismatch",
			`the artifact at ${offer.artifact.url} has the digest ${digest}, the source names ${offer.artifact.sha256}`,
		);
	return outcome.bytes;
}

/**
 * Verifies the artifact of an offer and yields its description. Fails with
 * `plugin_incompatible_workbench` when the `workbench` range of the artifact
 * misses `workbenchVersion`, the version of this instance (ADR-0074).
 */
export function installableDescriptionOf(
	bytes: Uint8Array,
	offer: SourcePluginOffer,
	workbenchVersion: string,
): ArtifactDescription {
	const description = verifiedDescriptionOf(bytes, offer);
	if (description.workbench === undefined) return description;
	const unmet = unmetWorkbenchRange(description.workbench, workbenchVersion);
	if (unmet !== undefined)
		throw new OperationError(
			"rejected",
			"plugin_incompatible_workbench",
			`${quote(offer.id)} ${offer.version} ${unmet}`,
		);
	return description;
}

function verifiedDescriptionOf(
	bytes: Uint8Array,
	{ id, version }: SourcePluginOffer,
): ArtifactDescription {
	try {
		return verifyArtifact(bytes, { pluginId: id, version }).description;
	} catch (error) {
		if (error instanceof UnsafeArtifactError)
			throw new OperationError(
				"rejected",
				"artifact_unsafe_path",
				error.message,
			);
		if (error instanceof InvalidArtifactError)
			throw new OperationError(
				"rejected",
				INVALID_ARTIFACT_CODES[error.kind],
				error.message,
			);
		throw error;
	}
}

export async function missingRequirementsOf(
	sql: Sql,
	requires: Readonly<Record<string, string>>,
	freshOffers: readonly SourcePluginOffer[],
): Promise<readonly Requirement[]> {
	const installed = new Map(
		z
			.array(versionRow)
			.parse(
				await sql`
					SELECT publisher || '/' || name AS plugin, version FROM core.plugins`,
			)
			.map(({ plugin, version }) => [plugin, version]),
	);
	const missing = Object.entries(requires)
		.filter(([plugin, range]) => {
			const version = installed.get(plugin);
			return version === undefined || !Bun.semver.satisfies(version, range);
		})
		.map(([plugin, range]) => ({ plugin, range }))
		.toSorted((left, right) => comparePluginIds(left.plugin, right.plugin));
	if (missing.length === 0) return [];
	const offered = [
		...z
			.array(offeredRow)
			.parse(await sql`SELECT offered FROM core.plugin_sources`)
			.flatMap(({ offered }) => offered),
		...freshOffers,
	];
	const unavailable = missing.filter(
		({ plugin, range }) =>
			!offered.some(
				({ id, version }) =>
					id === plugin && Bun.semver.satisfies(version, range),
			),
	);
	if (unavailable.length > 0)
		throw new OperationError(
			"rejected",
			"plugin_requirements_unavailable",
			`no source offers ${unavailable.map(({ plugin, range }) => `${quote(plugin)} (${range})`).join(", ")}, which the plugin requires`,
		);
	return missing;
}

/**
 * The operation that installs a plugin from its source, rejecting an artifact
 * whose `workbench` range misses `workbenchVersion`.
 */
export function installPluginOperationOf(workbenchVersion: string) {
	return defineInstanceOperation<
		ConfirmedInstallation,
		InstalledPlugin,
		CheckedArtifact
	>({
		name: "installPlugin",
		kind: "mutation",
		right: pluginManage.name,
		input: confirmedInstallation,
		output: installedPlugin,
		auditSubject: installationAudit,
		prepare: async (input, ctx) => {
			const { publisher } = pluginIdParts(pluginId(input.plugin));
			const url = await sourceUrlOf(ctx.sql, publisher);
			if (await isInstalled(ctx.sql, input.plugin))
				throw alreadyInstalled(input.plugin);
			const source = await fetchedSource(ctx, url);
			const offer = confirmedOffer(source.plugins, input);
			const bytes = await downloaded(ctx, offer);
			return {
				sourceUrl: url,
				bytes,
				requires:
					installableDescriptionOf(bytes, offer, workbenchVersion).requires ??
					{},
				offers: source.plugins,
			};
		},
		execute: async (input, ctx, artifact) => {
			const { publisher, name } = pluginIdParts(pluginId(input.plugin));
			const [source] = z
				.array(sourceRow)
				.max(1)
				.parse(
					await ctx.sql`
						SELECT id, url FROM core.plugin_sources
						WHERE publisher = ${publisher}
						FOR SHARE`,
				);
			if (source === undefined) throw sourceNotFound(publisher);
			if (source.url !== artifact.sourceUrl)
				throw sourceMoved(input.plugin, {
					fetched: artifact.sourceUrl,
					current: source.url,
				});
			const missingRequirements = await missingRequirementsOf(
				ctx.sql,
				artifact.requires,
				artifact.offers,
			);
			const [installed] = await ctx.sql`
				INSERT INTO core.plugins (publisher, name, version, digest, source, source_id, active, artifact, installed_at)
				VALUES (${publisher}, ${name}, ${input.version}, ${input.digest}, 'added', ${source.id}, false, ${artifact.bytes}, ${ctx.now()})
				ON CONFLICT (publisher, name) DO NOTHING
				RETURNING 1`;
			if (installed === undefined) throw alreadyInstalled(input.plugin);
			return {
				plugin: input.plugin,
				version: input.version,
				digest: input.digest,
				source: { publisher, url: source.url },
				missingRequirements: [...missingRequirements],
			};
		},
	});
}
