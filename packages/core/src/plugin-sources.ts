import { OperationError, type Sql } from "@workbench/sdk";
import { z } from "zod";
import { type AuditSubject, NO_AUDIT_SUBJECT } from "./audit-subject.ts";
import { Secret } from "./config.ts";
import {
	defineInstanceOperation,
	type InstanceContext,
	type PreparationContext,
} from "./operation-registry.ts";
import { pluginManage } from "./plugin-administration.ts";
import {
	isReservedPublisher,
	PUBLISHER_PATTERN,
	pluginId,
	pluginIdParts,
} from "./plugin-id.ts";
import {
	addPrivateSourceErrors,
	addSourceErrors,
	changeSourceTokenErrors,
	changeSourceUrlErrors,
	listSourcesErrors,
	removeSourceErrors,
	type sourceFailureErrors,
} from "./plugin-problems.ts";
import { quote } from "./quote.ts";
import {
	findInstanceSecretReadings,
	keepSecret,
	MAX_SECRETS_OF_A_HOLDER,
} from "./secrets.ts";
import type { SecretsKey } from "./secrets-key.ts";
import type {
	FetchedSource,
	SourceFailureReason,
	SourceToken,
} from "./sources-client.ts";

const MAX_URL_LENGTH = 2048;

const MAX_TOKEN_LENGTH = 4096;

const TOKEN_SECRET_PREFIX = "core.source.";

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
	.transform((value) => new URL(value).href)
	.pipe(z.string().max(MAX_URL_LENGTH));

const publisherName = z.string().regex(PUBLISHER_PATTERN);

const sourceTokenValue = z
	.string()
	.min(1)
	.max(MAX_TOKEN_LENGTH)
	.regex(
		/^[\x21-\x7e]+$/,
		"Not a token of visible ASCII characters without spaces",
	);

const storedSource = z.object({
	url: z.string(),
	token_secret: z.string().nullable(),
});

export type StoredSource = {
	readonly url: string;
	readonly tokenSecret: string | null;
};

export const sourceSummary = z.object({
	publisher: z.string(),
	url: z.string(),
});

type SourceSummary = z.infer<typeof sourceSummary>;

const offeredPlugin = z.object({
	id: z.string(),
	version: z.string(),
	description: z.string().nullable(),
	requires: z.record(z.string(), z.string()),
	optional: z.record(z.string(), z.string()).default({}),
	sha256: z.string().optional(),
});

const sourceRow = z.object({
	publisher: z.string(),
	url: z.string(),
	token_secret: z.string().nullable(),
	offered: z.array(offeredPlugin),
});

const availablePlugin = z.object({
	plugin: z.string(),
	publisher: z.string(),
	name: z.string(),
	version: z.string(),
	description: z.string().nullable(),
	requires: z.record(z.string(), z.string()),
	optional: z.record(z.string(), z.string()),
	digest: z.string().nullable(),
});

export const listedSources = z.object({
	sources: z.array(
		z.object({
			publisher: z.string(),
			url: z.string(),
			hasToken: z.boolean(),
			plugins: z.array(availablePlugin),
		}),
	),
});

export const SOURCE_FAILURE_CODES = {
	timed_out: "source_timed_out",
	server_error: "source_server_error",
	not_served: "source_not_served",
	too_large: "source_too_large",
	invalid: "source_invalid",
	unreachable: "source_unreachable",
} as const satisfies Record<
	SourceFailureReason,
	keyof typeof sourceFailureErrors
>;

const sourceAudit = (
	_input: unknown,
	{ publisher, url }: SourceSummary,
): AuditSubject => ({ ...NO_AUDIT_SUBJECT, source: { publisher, url } });

function originOf(url: string): string {
	return new URL(url).origin;
}

export function sourceTokenOf(url: string, secret: Secret): SourceToken {
	return { origin: originOf(url), secret };
}

function isSameOrigin(url: string, otherUrl: string): boolean {
	return originOf(url) === originOf(otherUrl);
}

async function deleteSourceToken(sql: Sql, tokenSecret: string): Promise<void> {
	await sql`
		DELETE FROM core.secrets
		WHERE scope = 'instance' AND holder = '' AND name = ${tokenSecret}`;
}

export function unopenableTokenDetail(url: string): string {
	return `the token of the source at ${url} cannot be opened with the SECRETS_KEY of the instance`;
}

export async function findSourceTokens(
	sql: Sql,
	key: SecretsKey,
	sources: readonly StoredSource[],
): Promise<ReadonlyMap<string, SourceToken>> {
	const readings = await findInstanceSecretReadings(
		sql,
		key,
		sources.flatMap(({ tokenSecret }) =>
			tokenSecret === null ? [] : [tokenSecret],
		),
	);
	return new Map(
		sources.flatMap(({ url, tokenSecret }) => {
			const reading =
				tokenSecret === null ? undefined : readings.get(tokenSecret);
			if (reading === undefined) return [];
			if (reading.kind === "unopenable")
				throw new OperationError(
					"rejected",
					SOURCE_FAILURE_CODES.not_served,
					unopenableTokenDetail(url),
				);
			return [[url, sourceTokenOf(url, reading.secret)]];
		}),
	);
}

export async function findStoredSource(
	sql: Sql,
	publisher: string,
): Promise<StoredSource | undefined> {
	const [source] = z
		.array(storedSource)
		.max(1)
		.parse(
			await sql`
				SELECT url, token_secret FROM core.plugin_sources
				WHERE publisher = ${publisher}`,
		);
	return source === undefined
		? undefined
		: { url: source.url, tokenSecret: source.token_secret };
}

export async function fetchedSource(
	ctx: PreparationContext,
	url: string,
	token: SourceToken | null,
): Promise<FetchedSource> {
	const outcome = await ctx.sources.fetchSource(new URL(url), token);
	if (outcome.kind === "failed")
		throw new OperationError(
			"rejected",
			SOURCE_FAILURE_CODES[outcome.reason],
			outcome.detail,
		);
	return outcome.source;
}

export function offeredOf(source: FetchedSource): string {
	return JSON.stringify(
		source.plugins.map(
			({ id, version, description, requires, optional, artifact }) => ({
				id,
				version,
				description,
				requires,
				optional,
				sha256: artifact.sha256,
			}),
		),
	);
}

export function sourceNotFound(publisher: string): OperationError {
	return new OperationError(
		"not_found",
		"source_not_found",
		`the instance has no source of the publisher ${quote(publisher)}`,
	);
}

function publisherChanged(
	url: string,
	source: FetchedSource,
	publisher: string,
): OperationError {
	return new OperationError(
		"conflict",
		"source_publisher_changed",
		`the source at ${url} names the publisher ${quote(source.publisher)}, not ${quote(publisher)}; add it as a source of its own`,
	);
}

function tokenSecretOf(publisher: string): string {
	return `${TOKEN_SECRET_PREFIX}${publisher}`;
}

async function keepSourceToken(
	ctx: InstanceContext,
	tokenSecret: string,
	token: string,
): Promise<void> {
	const isKept = await keepSecret(ctx.sql, ctx.secretsKey, {
		id: ctx.newId(),
		secret: {
			holder: { scope: "instance" },
			name: tokenSecret,
			value: token,
			at: ctx.now(),
		},
	});
	if (!isKept)
		throw new OperationError(
			"rejected",
			"too_many_secrets",
			`the instance keeps at most ${MAX_SECRETS_OF_A_HOLDER} secrets, the tokens of its private sources among them; remove a private source first`,
		);
}

async function lockedStoredSource(
	sql: Sql,
	publisher: string,
): Promise<z.infer<typeof storedSource>> {
	const [stored] = z
		.array(storedSource)
		.max(1)
		.parse(
			await sql`
				SELECT url, token_secret FROM core.plugin_sources
				WHERE publisher = ${publisher}
				FOR UPDATE`,
		);
	if (stored === undefined) throw sourceNotFound(publisher);
	return stored;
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

async function addableSource(
	ctx: PreparationContext,
	url: string,
	token: SourceToken | null,
): Promise<FetchedSource> {
	const source = await fetchedSource(ctx, url, token);
	if (isReservedPublisher(source.publisher))
		throw new OperationError(
			"rejected",
			"source_publisher_reserved",
			`the source at ${url} names the publisher ${quote(source.publisher)}, which the instance reserves for its built-in plugins`,
		);
	return source;
}

async function insertSource(
	ctx: InstanceContext,
	{
		url,
		source,
		tokenSecret,
	}: {
		readonly url: string;
		readonly source: FetchedSource;
		readonly tokenSecret: string | null;
	},
): Promise<void> {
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
		INSERT INTO core.plugin_sources (id, publisher, url, offered, token_secret, fetched_at, added_at)
		VALUES (${id}, ${publisher}, ${url}, ${offeredOf(source)}::text::jsonb, ${tokenSecret}, ${now}, ${now})
		ON CONFLICT (publisher) DO NOTHING
		RETURNING 1`;
	if (added === undefined) throw taken;
	await ctx.sql`
		UPDATE core.plugins SET source_id = ${id}
		WHERE publisher = ${publisher} AND source = 'added' AND source_id IS NULL`;
}

export const pluginSourceOperations = {
	listSources: defineInstanceOperation({
		name: "listSources",
		kind: "query",
		right: pluginManage.name,
		input: z.object({}),
		output: listedSources,
		errors: listSourcesErrors,
		execute: async (_input, ctx) => ({
			sources: z
				.array(sourceRow)
				.parse(
					await ctx.sql`
							SELECT publisher, url, token_secret, offered FROM core.plugin_sources
							ORDER BY publisher`,
				)
				.map(({ publisher, url, token_secret, offered }) => ({
					publisher,
					url,
					hasToken: token_secret !== null,
					plugins: offered.map(
						({ id, version, description, requires, optional, sha256 }) => ({
							plugin: id,
							...pluginIdParts(pluginId(id)),
							version,
							description,
							requires,
							optional,
							digest: sha256 ?? null,
						}),
					),
				})),
		}),
	}),
	addSource: defineInstanceOperation({
		name: "addSource",
		kind: "mutation",
		right: pluginManage.name,
		input: z.object({ url: sourceUrl }),
		output: sourceSummary,
		errors: addSourceErrors,
		auditSubject: sourceAudit,
		prepare: async ({ url }, ctx) => addableSource(ctx, url, null),
		execute: async ({ url }, ctx, source) => {
			await insertSource(ctx, { url, source, tokenSecret: null });
			return { publisher: source.publisher, url };
		},
	}),
	addPrivateSource: defineInstanceOperation({
		name: "addPrivateSource",
		kind: "mutation",
		right: pluginManage.name,
		input: z.object({ url: sourceUrl, token: sourceTokenValue }),
		output: sourceSummary,
		errors: addPrivateSourceErrors,
		auditSubject: sourceAudit,
		prepare: async ({ url, token }, ctx) =>
			addableSource(ctx, url, sourceTokenOf(url, new Secret(token))),
		execute: async ({ url, token }, ctx, source) => {
			const tokenSecret = tokenSecretOf(source.publisher);
			await insertSource(ctx, { url, source, tokenSecret });
			await keepSourceToken(ctx, tokenSecret, token);
			return { publisher: source.publisher, url };
		},
	}),
	changeSourceUrl: defineInstanceOperation({
		name: "changeSourceUrl",
		kind: "mutation",
		right: pluginManage.name,
		input: z.object({ publisher: publisherName, url: sourceUrl }),
		output: sourceSummary,
		errors: changeSourceUrlErrors,
		auditSubject: sourceAudit,
		prepare: async ({ publisher, url }, ctx) => {
			const current = await findStoredSource(ctx.sql, publisher);
			if (current === undefined) throw sourceNotFound(publisher);
			const token = isSameOrigin(current.url, url)
				? (await findSourceTokens(ctx.sql, ctx.secretsKey, [current])).get(
						current.url,
					)
				: undefined;
			const source = await fetchedSource(ctx, url, token ?? null);
			if (source.publisher !== publisher)
				throw publisherChanged(url, source, publisher);
			return source;
		},
		execute: async ({ publisher, url }, ctx, source) => {
			const stored = await lockedStoredSource(ctx.sql, publisher);
			const isTokenKept = isSameOrigin(stored.url, url);
			await ctx.sql`
				UPDATE core.plugin_sources
				SET url = ${url}, offered = ${offeredOf(source)}::text::jsonb, fetched_at = ${ctx.now()},
					token_secret = ${isTokenKept ? stored.token_secret : null}
				WHERE publisher = ${publisher}`;
			if (!isTokenKept && stored.token_secret !== null)
				await deleteSourceToken(ctx.sql, stored.token_secret);
			return { publisher, url };
		},
	}),
	changeSourceToken: defineInstanceOperation({
		name: "changeSourceToken",
		kind: "mutation",
		right: pluginManage.name,
		input: z.object({ publisher: publisherName, token: sourceTokenValue }),
		output: sourceSummary,
		errors: changeSourceTokenErrors,
		auditSubject: sourceAudit,
		prepare: async ({ publisher, token }, ctx) => {
			const stored = await findStoredSource(ctx.sql, publisher);
			if (stored === undefined) throw sourceNotFound(publisher);
			const source = await fetchedSource(
				ctx,
				stored.url,
				sourceTokenOf(stored.url, new Secret(token)),
			);
			if (source.publisher !== publisher)
				throw publisherChanged(stored.url, source, publisher);
			return { url: stored.url, source };
		},
		execute: async ({ publisher, token }, ctx, { url, source }) => {
			const stored = await lockedStoredSource(ctx.sql, publisher);
			if (stored.url !== url)
				throw new OperationError(
					"conflict",
					"source_url_changed",
					`the source of the publisher ${quote(publisher)} moved from ${url} to ${stored.url} while it was fetched; change its token again`,
				);
			const tokenSecret = tokenSecretOf(publisher);
			await keepSourceToken(ctx, tokenSecret, token);
			await ctx.sql`
				UPDATE core.plugin_sources
				SET token_secret = ${tokenSecret}, offered = ${offeredOf(source)}::text::jsonb, fetched_at = ${ctx.now()}
				WHERE publisher = ${publisher}`;
			return { publisher, url };
		},
	}),
	removeSource: defineInstanceOperation({
		name: "removeSource",
		kind: "mutation",
		right: pluginManage.name,
		input: z.object({ publisher: publisherName }),
		output: sourceSummary,
		errors: removeSourceErrors,
		auditSubject: sourceAudit,
		execute: async ({ publisher }, ctx) => {
			const [removed] = z
				.array(sourceSummary.extend({ token_secret: z.string().nullable() }))
				.max(1)
				.parse(
					await ctx.sql`
							DELETE FROM core.plugin_sources
							WHERE publisher = ${publisher}
							RETURNING publisher, url, token_secret`,
				);
			if (removed === undefined) throw sourceNotFound(publisher);
			if (removed.token_secret !== null)
				await deleteSourceToken(ctx.sql, removed.token_secret);
			return { publisher: removed.publisher, url: removed.url };
		},
	}),
};
