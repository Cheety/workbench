import { readFileSync } from "node:fs";
import { type Actor, type ActorId, workspaceId } from "@workbench/sdk";
import { SQL } from "bun";
import { authenticateToken } from "../api-tokens.ts";
import type { PluginClient } from "../client/client-catalog.ts";
import { createCollabStore } from "../collab-documents.ts";
import { loadConfig, Secret } from "../config.ts";
import { setSystemTimer } from "../hook-timeout.ts";
import type { HttpApi } from "../http-api.ts";
import type { PluginPackage } from "../kernel.ts";
import { grantMembership } from "../memberships.ts";
import { newOidcLoginChecks, type OidcLogInSetup } from "../oidc-api.ts";
import { linkOidcIdentity } from "../oidc-identities.ts";
import { connectOidcProvider, type OidcFetch } from "../oidc-provider.ts";
import {
	createOperationPipeline,
	type OperationPipeline,
} from "../operation-pipeline.ts";
import { isInstanceAdminOf } from "../operation-registry.ts";
import { quote } from "../quote.ts";
import { createRealtimeHub } from "../realtime-hub.ts";
import { roleName } from "../role-name.ts";
import {
	CORE_MIGRATIONS_DIRECTORY,
	type MigrationRunner,
	migrateCoreSchema,
} from "../schema-migrations.ts";
import type { SecretsKey } from "../secrets-key.ts";
import { startServer } from "../server.ts";
import { createServiceAccount } from "../service-accounts.ts";
import { createSessionsWithPasswordChecks } from "../sessions.ts";
import { createUser } from "../users.ts";
import { createWorkspace } from "../workspaces.ts";
import {
	CHEAP_PASSWORD_CHECKS,
	hashPasswordCheaply,
} from "./cheap-password-hash.ts";
import {
	FAKE_OIDC_CLIENT_ID,
	FAKE_OIDC_CLIENT_SECRET,
	FAKE_OIDC_ISSUER,
} from "./fake-oidc-provider.ts";
import { OFFLINE_SOURCES } from "./fake-source.ts";
import { startInstancePlugins } from "./instance-plugins.ts";
import {
	createFreshDatabase,
	type FreshDatabase,
	PostgresGate,
} from "./postgres.ts";
import { type LogEntry, recordingLogger } from "./recording-logger.ts";
import {
	countingRandomBytes,
	TEST_SECRETS_KEY,
	testSecretsKey,
} from "./secrets-key.ts";

export const API_INSTANCE_WORKSPACE = workspaceId(
	"00000000-0000-4000-8000-00000000aaaa",
);

const NOW = new Date("2026-11-26T08:00:00.000Z");

const NOT_STOPPED = new AbortController().signal;

const OIDC_REDIRECT_URL = new URL(
	"https://workbench.example/api/session/oidc/callback",
);

const OIDC_PROVIDER_TIMEOUT_MS = 10_000;

export type ApiInstanceOptions = {
	readonly oidcFetch: OidcFetch | null;
	readonly secretsKey?: SecretsKey;
	readonly pluginClients?: ReadonlyMap<string, PluginClient>;
};

export class OidcIdentityNotLinkedError extends Error {
	constructor(reason: string) {
		super(`the OIDC identity was not linked: ${reason}`);
		this.name = "OidcIdentityNotLinkedError";
	}
}

export type IdentifiedToken = {
	readonly token: string;
	readonly serviceAccountId: ActorId;
	readonly apiTokenId: string;
};

export class UnidentifiedApiTokenError extends Error {
	constructor(tokensFound: number) {
		super(
			`the new service account has ${tokensFound} API tokens, expected exactly one`,
		);
		this.name = "UnidentifiedApiTokenError";
	}
}

export type ApiInstance = {
	readonly url: string;
	readonly database: FreshDatabase;
	readonly logEntries: readonly LogEntry[];
	readonly invoke: OperationPipeline["invoke"];
	refuseAuthenticationDatabase(): void;
	issueToken(role: string): Promise<string>;
	issueIdentifiedToken(role: string): Promise<IdentifiedToken>;
	issueInstanceAdminToken(): Promise<IdentifiedToken>;
	createUser(name: string, password: string): Promise<ActorId>;
	createInstanceAdminUser(name: string, password: string): Promise<ActorId>;
	linkOidcIdentity(user: ActorId, subject: string): Promise<void>;
	setClock(now: Date): void;
	post(
		path: string,
		body: string,
		headers: Headers | Record<string, string>,
	): Promise<Response>;
	send(method: string, path: string): Promise<Response>;
	stop(): Promise<void>;
};

export async function startApiInstance(
	plugins: readonly PluginPackage[],
	options: ApiInstanceOptions = { oidcFetch: null },
): Promise<ApiInstance> {
	const cleanups: (() => Promise<void>)[] = [];
	const stop = async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	};
	try {
		return await startedApiInstance(plugins, options, cleanups, stop);
	} catch (error) {
		await stop();
		throw error;
	}
}

function testOidcLogInSetup(fetch: OidcFetch): OidcLogInSetup {
	let draws = 0;
	const randomBytes = (length: number) => {
		draws += 1;
		return new Uint8Array(length).fill(draws);
	};
	return {
		provider: connectOidcProvider(
			{
				issuer: FAKE_OIDC_ISSUER,
				clientId: FAKE_OIDC_CLIENT_ID,
				clientSecret: new Secret(FAKE_OIDC_CLIENT_SECRET),
				redirectUrl: OIDC_REDIRECT_URL,
			},
			{ fetch, timeoutMs: OIDC_PROVIDER_TIMEOUT_MS },
		),
		newLoginChecks: () => newOidcLoginChecks(randomBytes),
	};
}

async function startedApiInstance(
	plugins: readonly PluginPackage[],
	options: ApiInstanceOptions,
	cleanups: (() => Promise<void>)[],
	stop: () => Promise<void>,
): Promise<ApiInstance> {
	const { logger, entries } = recordingLogger();
	const database = await createFreshDatabase();
	cleanups.push(() => database.drop());
	const authenticationGate = PostgresGate.create(database.url);
	authenticationGate.forward();
	const authenticationSql = new SQL(authenticationGate.url, {
		max: 1,
		connectionTimeout: 10,
	});
	cleanups.push(async () => {
		await authenticationSql.close();
		authenticationGate.close();
	});
	const sessionsSql = new SQL(database.url, { max: 2 });
	cleanups.push(() => sessionsSql.close());
	const runner: MigrationRunner = {
		databaseUrl: new Secret(database.url),
		connectionTimeoutMs: 10_000,
		statementTimeoutMs: 60_000,
		logger,
	};
	await migrateCoreSchema(runner, CORE_MIGRATIONS_DIRECTORY, NOT_STOPPED);
	let issuedPluginServiceAccountIds = 0;
	const running = await startInstancePlugins({
		sql: database.sql,
		runner,
		packages: plugins,
		now: () => NOW,
		newId: () => {
			issuedPluginServiceAccountIds += 1;
			return `00000000-0000-4000-9000-${String(issuedPluginServiceAccountIds).padStart(12, "0")}`;
		},
		logger,
	});
	cleanups.push(async () => {
		await running.deactivate();
	});
	await createWorkspace(database.sql, {
		id: API_INSTANCE_WORKSPACE,
		name: "Accounts",
		createdAt: NOW,
	});
	let issuedIds = 0;
	const newId = () => {
		issuedIds += 1;
		return `00000000-0000-4000-8000-${String(issuedIds).padStart(12, "0")}`;
	};
	let clock = NOW;
	const realtime = createRealtimeHub({
		sql: database.sql,
		logger,
		setTimer: setSystemTimer,
		documents: createCollabStore({
			sql: database.sql,
			events: running.events,
			startRolesGranting: (right) =>
				running.operations.startRolesGranting(right),
			now: () => clock,
			newId,
			eventsCommitted: () => {},
		}),
	});
	cleanups.push(() => realtime.stop());
	const instanceAdmins: Actor[] = [];
	const isInstanceAdmin = isInstanceAdminOf(instanceAdmins);
	let issuedTokens = 0;
	let createdTokens = 0;
	let createdInvitations = 0;
	let issuedSessions = 0;
	let issuedCorrelationIds = 0;
	const api: HttpApi = {
		authenticate: (token) => authenticateToken(authenticationSql, token, clock),
		sessions: await createSessionsWithPasswordChecks(
			{
				sql: sessionsSql,
				now: () => clock,
				newId,
				newSessionToken: () => {
					issuedSessions += 1;
					return new Secret(`wbs_test-session-${issuedSessions}`);
				},
			},
			CHEAP_PASSWORD_CHECKS,
		),
		isInstanceAdmin,
		oidc:
			options.oidcFetch === null ? null : testOidcLogInSetup(options.oidcFetch),
		pipeline: createOperationPipeline({
			sql: database.sql,
			registry: running.operations,
			settings: running.settings,
			services: running.services,
			contributions: running.contributions,
			events: running.events,
			now: () => clock,
			newId,
			newAuditEntryId: newId,
			newEventId: newId,
			eventsCommitted: () => {},
			jobs: running.jobs,
			newJobId: newId,
			jobsCommitted: () => {},
			restartRequested: () => {},
			random: () => 0.5,
			newApiToken: () => {
				createdTokens += 1;
				return new Secret(`wbt_created-token-${createdTokens}`);
			},
			newInvitationToken: () => {
				createdInvitations += 1;
				return new Secret(`wbi_created-invitation-${createdInvitations}`);
			},
			secretsKey: options.secretsKey ?? testSecretsKey(),
			sources: OFFLINE_SOURCES,
			execTimer: setSystemTimer,
			isInstanceAdmin,
			presenceIn: realtime.presenceIn,
			logger,
		}),
		operations: running.operations,
		activePlugins: () => running.active,
		pluginClients: options.pluginClients ?? new Map(),
		realtime,
	};
	const server = startServer({
		port: 0,
		logger,
		checkDatabase: async () => ({ reachable: true }),
		newCorrelationId: () => {
			issuedCorrelationIds += 1;
			return `request-${issuedCorrelationIds}`;
		},
		startupStatus: () => "started",
		api,
		client: null,
		pluginFiles: new Map(),
		stopDeadline: { ms: 5_000, setTimer: setSystemTimer },
	});
	cleanups.push(() => server.stop());
	const url = `http://127.0.0.1:${server.port}`;
	const issueAccount = async (): Promise<IdentifiedToken> => {
		issuedTokens += 1;
		const issued = await createServiceAccount(
			database.sql,
			{ name: `agent ${issuedTokens}`, validDays: 30 },
			{
				now: () => clock,
				newId,
				newToken: () => new Secret(`wbt_test-token-${issuedTokens}`),
			},
		);
		const tokens: { id: string }[] =
			await database.sql`SELECT id FROM core.api_tokens WHERE service_account_id = ${issued.serviceAccountId}`;
		const [apiToken, ...unexpected] = tokens;
		if (apiToken === undefined || unexpected.length > 0)
			throw new UnidentifiedApiTokenError(tokens.length);
		return {
			token: issued.token.reveal(),
			serviceAccountId: issued.serviceAccountId,
			apiTokenId: apiToken.id,
		};
	};
	const issueIdentifiedToken = async (
		role: string,
	): Promise<IdentifiedToken> => {
		const issued = await issueAccount();
		await grantMembership(database.sql, {
			workspace: API_INSTANCE_WORKSPACE,
			actor: { kind: "service_account", id: issued.serviceAccountId },
			role: roleName(role),
			createdAt: clock,
		});
		return issued;
	};
	const createTestUser = async (
		name: string,
		password: string,
	): Promise<ActorId> => {
		const creation = await createUser(
			database.sql,
			{ name, password: new Secret(password) },
			{ now: () => clock, newId, hashPassword: hashPasswordCheaply },
		);
		if (!creation.created)
			throw new Error(`another user has the name ${quote(name)} already`);
		return creation.id;
	};
	return {
		url,
		database,
		logEntries: entries,
		invoke: (call) => api.pipeline.invoke(call),
		refuseAuthenticationDatabase: () => authenticationGate.refuse(),
		issueToken: async (role) => (await issueIdentifiedToken(role)).token,
		issueIdentifiedToken,
		issueInstanceAdminToken: async () => {
			const issued = await issueAccount();
			instanceAdmins.push({
				kind: "service_account",
				id: issued.serviceAccountId,
			});
			return issued;
		},
		createUser: createTestUser,
		createInstanceAdminUser: async (name, password) => {
			const id = await createTestUser(name, password);
			const loaded = loadConfig({
				env: {
					DATABASE_URL: database.url,
					SECRETS_KEY: TEST_SECRETS_KEY,
					INSTANCE_ADMIN_USERS: id,
				},
				readSecretFile: (path) => readFileSync(path, "utf8"),
				randomBytes: countingRandomBytes(),
			});
			if (!loaded.valid)
				throw new Error(
					`the configuration naming the user ${quote(id)} as instance admin is invalid`,
				);
			instanceAdmins.push(...loaded.config.instanceAdmins);
			return id;
		},
		linkOidcIdentity: async (user, subject) => {
			const link = await linkOidcIdentity(database.sql, {
				identity: { issuer: FAKE_OIDC_ISSUER, subject },
				user,
				createdAt: clock,
			});
			if (!link.linked) throw new OidcIdentityNotLinkedError(link.reason);
		},
		setClock: (now) => {
			clock = now;
		},
		post: (path, body, headers) =>
			fetch(`${url}${path}`, { method: "POST", body, headers }),
		send: (method, path) => fetch(`${url}${path}`, { method }),
		stop,
	};
}
