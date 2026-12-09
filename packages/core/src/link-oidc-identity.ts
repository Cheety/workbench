import { parseArgs } from "node:util";
import { SQL } from "bun";
import { z } from "zod";
import {
	type Config,
	InvalidConfigError,
	loadConfigFromEnvironment,
} from "./config.ts";
import { describeThrown } from "./failure-reason.ts";
import { setSystemTimer } from "./hook-timeout.ts";
import { createLogger, type Logger } from "./logger.ts";
import { linkOidcIdentity, oidcSubjectSchema } from "./oidc-identities.ts";
import {
	CORE_MIGRATIONS_DIRECTORY,
	migrateCoreSchema,
} from "./schema-migrations.ts";

const USAGE = "usage: link-oidc-identity --user <user ID> --subject <subject>";

const CONNECTION_TIMEOUT_MS = 10_000;

const STATEMENT_TIMEOUT_MS = 60_000;

const MIGRATION_LOCK_RETRY_MS = 1000;

const NOT_STOPPED = new AbortController().signal;

const NOT_LINKED = "oidc identity not linked";

const now = (): Date => new Date();

const randomBytes = (length: number): Uint8Array =>
	crypto.getRandomValues(new Uint8Array(length));

const linkArguments = z.object({
	user: z.uuid(),
	subject: oidcSubjectSchema,
});

function readArguments(
	args: readonly string[],
): z.infer<typeof linkArguments> | undefined {
	try {
		const { values } = parseArgs({
			args: [...args],
			options: { user: { type: "string" }, subject: { type: "string" } },
			strict: true,
			allowPositionals: false,
		});
		const parsed = linkArguments.safeParse(values);
		return parsed.success ? parsed.data : undefined;
	} catch (error) {
		if (error instanceof TypeError) return undefined;
		throw error;
	}
}

function abort(
	logger: Logger,
	message: string,
	details: Record<string, unknown>,
): never {
	logger.error(message, details);
	process.exit(1);
}

const logger = createLogger({
	level: "info",
	now,
	write: (line) => process.stderr.write(`${line}\n`),
});

const given = readArguments(Bun.argv.slice(2));
if (given === undefined) {
	process.stderr.write(`${USAGE}\n`);
	process.exit(1);
}

let config: Config;
try {
	config = loadConfigFromEnvironment(randomBytes);
} catch (error) {
	if (!(error instanceof InvalidConfigError)) throw error;
	abort(logger, "invalid configuration, not linking an oidc identity", {
		issues: error.issues,
	});
}
if (config.oidc === null)
	abort(logger, NOT_LINKED, { reason: "oidc_not_configured" });
const issuer = config.oidc.issuer;

const migrated = await migrateCoreSchema(
	{
		databaseUrl: config.databaseUrl,
		connectionTimeoutMs: CONNECTION_TIMEOUT_MS,
		statementTimeoutMs: STATEMENT_TIMEOUT_MS,
		lockRetryDelayMs: () => MIGRATION_LOCK_RETRY_MS,
		setTimer: setSystemTimer,
		logger,
	},
	CORE_MIGRATIONS_DIRECTORY,
	NOT_STOPPED,
).catch((error: unknown) =>
	abort(logger, NOT_LINKED, {
		reason: "core_schema_not_migrated",
		error: describeThrown(error),
	}),
);
if (migrated !== "migrated")
	abort(logger, NOT_LINKED, { reason: "core_schema_not_migrated" });

const sql = new SQL(config.databaseUrl.reveal(), {
	max: 1,
	connectionTimeout: CONNECTION_TIMEOUT_MS / 1000,
	connection: { statement_timeout: STATEMENT_TIMEOUT_MS },
});
const link = await linkOidcIdentity(sql, {
	identity: { issuer, subject: given.subject },
	user: given.user,
	createdAt: now(),
})
	.finally(() => sql.close())
	.catch((error: unknown) =>
		abort(logger, NOT_LINKED, {
			reason: "database_failed",
			error: describeThrown(error),
		}),
	);
if (!link.linked) abort(logger, NOT_LINKED, { reason: link.reason });
process.stdout.write(
	`${JSON.stringify({ user: given.user, subject: given.subject })}\n`,
);
