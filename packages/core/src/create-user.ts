import { parseArgs } from "node:util";
import { SQL } from "bun";
import {
	type Config,
	InvalidConfigError,
	loadConfigFromEnvironment,
	Secret,
} from "./config.ts";
import { describeThrown } from "./failure-reason.ts";
import { setSystemTimer } from "./hook-timeout.ts";
import { createLogger, type Logger } from "./logger.ts";
import {
	CORE_MIGRATIONS_DIRECTORY,
	migrateCoreSchema,
} from "./schema-migrations.ts";
import {
	checkPassword,
	createUser,
	InvalidPasswordError,
	PASSWORD_RULE,
	UserNameTakenError,
	userNameSchema,
} from "./users.ts";

const USAGE =
	"usage: create-user --name <name>, with the password on standard input";

const CONNECTION_TIMEOUT_MS = 10_000;

const STATEMENT_TIMEOUT_MS = 60_000;

const MIGRATION_LOCK_RETRY_MS = 1000;

const NOT_STOPPED = new AbortController().signal;

const LINE_END = /\r?\n$/;

const now = (): Date => new Date();

const randomBytes = (length: number): Uint8Array =>
	crypto.getRandomValues(new Uint8Array(length));

function readName(args: readonly string[]): string | undefined {
	try {
		const { values } = parseArgs({
			args: [...args],
			options: { name: { type: "string" } },
			strict: true,
			allowPositionals: false,
		});
		const parsed = userNameSchema.safeParse(values.name);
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

function exitWith(line: string): never {
	process.stderr.write(`${line}\n`);
	process.exit(1);
}

const logger = createLogger({
	level: "info",
	now,
	write: (line) => process.stderr.write(`${line}\n`),
});

const name = readName(Bun.argv.slice(2));
if (name === undefined) exitWith(USAGE);

const password = new Secret((await Bun.stdin.text()).replace(LINE_END, ""));
try {
	checkPassword(password);
} catch (error) {
	if (!(error instanceof InvalidPasswordError)) throw error;
	exitWith(PASSWORD_RULE);
}

let config: Config;
try {
	config = loadConfigFromEnvironment(randomBytes);
} catch (error) {
	if (!(error instanceof InvalidConfigError)) throw error;
	abort(logger, "invalid configuration, not creating a user", {
		issues: error.issues,
	});
}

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
	abort(logger, "user not created", {
		reason: "core_schema_not_migrated",
		error: describeThrown(error),
	}),
);
if (migrated !== "migrated")
	abort(logger, "user not created", { reason: "core_schema_not_migrated" });

const sql = new SQL(config.databaseUrl.reveal(), {
	max: 1,
	connectionTimeout: CONNECTION_TIMEOUT_MS / 1000,
	connection: { statement_timeout: STATEMENT_TIMEOUT_MS },
});
const user = await createUser(
	sql,
	{ name, password },
	{ now, newId: () => crypto.randomUUID() },
)
	.finally(() => sql.close())
	.catch((error: unknown) => {
		if (error instanceof UserNameTakenError)
			abort(logger, "user not created", { reason: "name_taken" });
		return abort(logger, "user not created", {
			reason: "database_failed",
			error: describeThrown(error),
		});
	});
process.stdout.write(`${JSON.stringify({ user })}\n`);
