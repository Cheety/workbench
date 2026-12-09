import { OperationError, type Sql } from "@workbench/sdk";
import { z } from "zod";
import { type AuditSubject, NO_AUDIT_SUBJECT } from "./audit-subject.ts";
import {
	defineInstanceOperation,
	type PreparationContext,
} from "./operation-registry.ts";
import { pluginManage } from "./plugin-administration.ts";
import {
	isReservedPublisher,
	PUBLISHER_PATTERN,
	pluginId,
	pluginIdParts,
} from "./plugin-id.ts";
import { quote } from "./quote.ts";
import type { FetchedSource, SourceFailureReason } from "./sources-client.ts";

const MAX_URL_LENGTH = 2048;

const sourceUrl = z
	.string()
	.max(MAX_URL_LENGTH)
	.refine((value) => {
		if (!URL.canParse(value)) return false;
		const url = new URL(value);
		return (
			(url.protocol === "http:" || url.protocol === "https:") &&
			url.username === "" &&
			url.password === ""
		);
	}, "Not an HTTP or HTTPS URL without credentials")
	// The URL is fetched, stored and answered as its normalized href, which the
	// table checks case-sensitively and may be longer than the input.
	.transform((value) => new URL(value).href)
	.pipe(z.string().max(MAX_URL_LENGTH));

const publisherName = z.string().regex(PUBLISHER_PATTERN);

const sourceSummary = z.object({ publisher: z.string(), url: z.string() });

type SourceSummary = z.infer<typeof sourceSummary>;

const offeredPlugin = z.object({
	id: z.string(),
	version: z.string(),
	description: z.string().nullable(),
	requires: z.record(z.string(), z.string()),
});

const sourceRow = z.object({
	publisher: z.string(),
	url: z.string(),
	offered: z.array(offeredPlugin),
});

const availablePlugin = z.object({
	plugin: z.string(),
	publisher: z.string(),
	name: z.string(),
	version: z.string(),
	description: z.string().nullable(),
	requires: z.record(z.string(), z.string()),
});

const listedSources = z.object({
	sources: z.array(
		z.object({
			publisher: z.string(),
			url: z.string(),
			plugins: z.array(availablePlugin),
		}),
	),
});

const FAILURE_CODES: Readonly<Record<SourceFailureReason, string>> = {
	timed_out: "source_timed_out",
	server_error: "source_server_error",
	not_served: "source_not_served",
	too_large: "source_too_large",
	invalid: "source_invalid",
	unreachable: "source_unreachable",
};

const sourceAudit = (
	_input: unknown,
	{ publisher, url }: SourceSummary,
): AuditSubject => ({ ...NO_AUDIT_SUBJECT, source: { publisher, url } });

async function fetched(
	ctx: PreparationContext,
	url: string,
): Promise<FetchedSource> {
	const outcome = await ctx.sources.fetchSource(new URL(url));
	if (outcome.kind === "failed")
		throw new OperationError(
			"rejected",
			FAILURE_CODES[outcome.reason],
			outcome.detail,
		);
	return outcome.source;
}

function offeredOf(source: FetchedSource): string {
	return JSON.stringify(
		source.plugins.map(({ id, version, description, requires }) => ({
			id,
			version,
			description,
			requires,
		})),
	);
}

function sourceNotFound(publisher: string): OperationError {
	return new OperationError(
		"not_found",
		"source_not_found",
		`the instance has no source of the publisher ${quote(publisher)}`,
	);
}

async function isPublisherTaken(sql: Sql, publisher: string): Promise<boolean> {
	const [taken] = await sql`
		SELECT 1 FROM core.plugin_sources WHERE publisher = ${publisher}
		UNION ALL
		SELECT 1 FROM core.plugins
		WHERE publisher = ${publisher} AND source = 'built_in'
		LIMIT 1`;
	return taken !== undefined;
}

/**
 * Fetching happens in the preparation, after the pipeline authorized the call,
 * so that no actor without the right can make the instance send a request, and
 * before the transaction opens, so that a slow source holds no connection and
 * no lock.
 */
export const pluginSourceOperations = {
	listSources: defineInstanceOperation({
		name: "listSources",
		kind: "query",
		right: pluginManage.name,
		input: z.object({}),
		output: listedSources,
		execute: async (_input, ctx) => ({
			sources: z
				.array(sourceRow)
				.parse(
					await ctx.sql`
							SELECT publisher, url, offered FROM core.plugin_sources
							ORDER BY publisher`,
				)
				.map(({ publisher, url, offered }) => ({
					publisher,
					url,
					plugins: offered.map(({ id, version, description, requires }) => ({
						plugin: id,
						...pluginIdParts(pluginId(id)),
						version,
						description,
						requires,
					})),
				})),
		}),
	}),
	addSource: defineInstanceOperation({
		name: "addSource",
		kind: "mutation",
		right: pluginManage.name,
		input: z.object({ url: sourceUrl }),
		output: sourceSummary,
		auditSubject: sourceAudit,
		prepare: async ({ url }, ctx) => {
			const source = await fetched(ctx, url);
			if (isReservedPublisher(source.publisher))
				throw new OperationError(
					"rejected",
					"source_publisher_reserved",
					`the source at ${url} names the publisher ${quote(source.publisher)}, which the instance reserves for its built-in plugins`,
				);
			return source;
		},
		execute: async ({ url }, ctx, source) => {
			const { publisher } = source;
			const taken = new OperationError(
				"conflict",
				"source_publisher_taken",
				`the instance already has a source or a built-in plugin of the publisher ${quote(publisher)}; change the URL of its source instead`,
			);
			if (await isPublisherTaken(ctx.sql, publisher)) throw taken;
			const now = ctx.now();
			const id = ctx.newId();
			const [added] = await ctx.sql`
					INSERT INTO core.plugin_sources (id, publisher, url, offered, fetched_at, added_at)
					VALUES (${id}, ${publisher}, ${url}, ${offeredOf(source)}::text::jsonb, ${now}, ${now})
					ON CONFLICT (publisher) DO NOTHING
					RETURNING 1`;
			if (added === undefined) throw taken;
			// The publisher is unique in the instance, so plugins installed from an
			// earlier source of it, which was removed, belong to this one.
			await ctx.sql`
					UPDATE core.plugins SET source_id = ${id}
					WHERE publisher = ${publisher} AND source = 'added' AND source_id IS NULL`;
			return { publisher, url };
		},
	}),
	changeSourceUrl: defineInstanceOperation({
		name: "changeSourceUrl",
		kind: "mutation",
		right: pluginManage.name,
		input: z.object({ publisher: publisherName, url: sourceUrl }),
		output: sourceSummary,
		auditSubject: sourceAudit,
		prepare: async ({ publisher, url }, ctx) => {
			const [current] = await ctx.sql`
					SELECT 1 FROM core.plugin_sources WHERE publisher = ${publisher}`;
			if (current === undefined) throw sourceNotFound(publisher);
			const source = await fetched(ctx, url);
			if (source.publisher !== publisher)
				throw new OperationError(
					"conflict",
					"source_publisher_changed",
					`the source at ${url} names the publisher ${quote(source.publisher)}, not ${quote(publisher)}; add it as a source of its own`,
				);
			return source;
		},
		execute: async ({ publisher, url }, ctx, source) => {
			const [changed] = await ctx.sql`
					UPDATE core.plugin_sources
					SET url = ${url}, offered = ${offeredOf(source)}::text::jsonb, fetched_at = ${ctx.now()}
					WHERE publisher = ${publisher}
					RETURNING 1`;
			if (changed === undefined) throw sourceNotFound(publisher);
			return { publisher, url };
		},
	}),
	removeSource: defineInstanceOperation({
		name: "removeSource",
		kind: "mutation",
		right: pluginManage.name,
		input: z.object({ publisher: publisherName }),
		output: sourceSummary,
		auditSubject: sourceAudit,
		execute: async ({ publisher }, ctx) => {
			const [removed] = z
				.array(sourceSummary)
				.max(1)
				.parse(
					await ctx.sql`
							DELETE FROM core.plugin_sources
							WHERE publisher = ${publisher}
							RETURNING publisher, url`,
				);
			if (removed === undefined) throw sourceNotFound(publisher);
			return removed;
		},
	}),
};
