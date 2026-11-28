import { type Actor, defineCronJob } from "@workbench/sdk";
import type { SQL } from "bun";
import { z } from "zod";
import { type LoginOutcome, recordLoginAuditEntry } from "./audit.ts";
import { Secret } from "./config.ts";
import type { Logger } from "./logger.ts";
import { forgetFailedLogins, reserveLoginAttempt } from "./login-throttle.ts";
import {
	findUserByName,
	PASSWORD_ALGORITHM,
	type StoredUser,
} from "./users.ts";

export const SESSION_TOKEN_PREFIX = "wbs_";

const SESSION_TOKEN_BYTES = 32;

export const SESSION_LIFETIME_MS = 12 * 60 * 60 * 1000;

const MOST_REMOVED_PER_RUN = 1000;

const CSRF_TOKEN_CONTEXT = "workbench-csrf:";

const PASSWORD_OF_NO_USER = "workbench: no user has this name";

export type Credentials = {
	readonly name: string;
	readonly password: Secret;
};

export type SessionUser = {
	readonly id: string;
	readonly name: string;
};

export type OpenedSession = {
	readonly user: SessionUser;
	readonly csrfToken: string;
	readonly expiresAt: Date;
};

export type LogInResult =
	| ({ readonly loggedIn: true; readonly sessionToken: Secret } & OpenedSession)
	| { readonly loggedIn: false; readonly reason: "invalid_credentials" }
	| {
			readonly loggedIn: false;
			readonly reason: "throttled";
			readonly retryAfterMs: number;
	  };

export type RejectedSessionReason = "unknown_session" | "expired_session";

export type SessionAuthentication =
	| ({ readonly authenticated: true; readonly actor: Actor } & OpenedSession)
	| { readonly authenticated: false; readonly reason: RejectedSessionReason };

export type Sessions = {
	logIn(credentials: Credentials, logger: Logger): Promise<LogInResult>;
	authenticate(sessionToken: string): Promise<SessionAuthentication>;
	logOut(sessionToken: string): Promise<void>;
};

export type SessionsOptions = {
	readonly sql: SQL;
	readonly now: () => Date;
	readonly newId: () => string;
	readonly newSessionToken: () => Secret;
};

const sessionRow = z.object({
	user_id: z.string(),
	name: z.string(),
	expires_at: z.date(),
});

export function newSessionToken(
	randomBytes: (length: number) => Uint8Array,
): Secret {
	return new Secret(
		`${SESSION_TOKEN_PREFIX}${Buffer.from(randomBytes(SESSION_TOKEN_BYTES)).toString("base64url")}`,
	);
}

function sessionTokenHash(token: string): string {
	return new Bun.CryptoHasher("sha256").update(token).digest("hex");
}

function csrfTokenOf(sessionToken: string): string {
	return new Bun.CryptoHasher("sha256")
		.update(`${CSRF_TOKEN_CONTEXT}${sessionToken}`)
		.digest("base64url");
}

export async function createSessions(
	options: SessionsOptions,
): Promise<Sessions> {
	const hashOfNoUser = await Bun.password.hash(PASSWORD_OF_NO_USER, {
		algorithm: PASSWORD_ALGORITHM,
	});
	const verifyAgainstNoUser = (password: Secret): Promise<boolean> =>
		Bun.password.verify(password.reveal(), hashOfNoUser);
	const audit = (sql: SQL, outcome: LoginOutcome, occurredAt: Date) =>
		recordLoginAuditEntry(sql, { id: options.newId(), occurredAt, outcome });
	const recordFailure = async (
		outcome: Extract<LoginOutcome, { result: "login_failed" }>,
		logger: Logger,
	): Promise<void> => {
		await audit(options.sql, outcome, options.now());
		logger.warn("login failed", {
			reason: outcome.reason,
			...(outcome.user === null ? {} : { user: outcome.user }),
		});
	};
	const failed = async (
		outcome: Extract<LoginOutcome, { result: "login_failed" }>,
		logger: Logger,
	): Promise<LogInResult> => {
		await recordFailure(outcome, logger);
		return { loggedIn: false, reason: "invalid_credentials" };
	};
	const openSession = async (
		user: StoredUser,
		attemptedName: string,
		logger: Logger,
	): Promise<LogInResult> => {
		const createdAt = options.now();
		const expiresAt = new Date(createdAt.getTime() + SESSION_LIFETIME_MS);
		const sessionToken = options.newSessionToken();
		await options.sql.begin(async (transaction) => {
			await transaction`
				INSERT INTO core.sessions (id, user_id, token_hash, created_at, expires_at)
				VALUES (${options.newId()}, ${user.id}, ${sessionTokenHash(sessionToken.reveal())}, ${createdAt}, ${expiresAt})`;
			await forgetFailedLogins(transaction, attemptedName);
			await audit(
				transaction,
				{ result: "logged_in", user: user.id },
				createdAt,
			);
		});
		logger.info("user logged in", { user: user.id });
		return {
			loggedIn: true,
			sessionToken,
			user: { id: user.id, name: user.name },
			csrfToken: csrfTokenOf(sessionToken.reveal()),
			expiresAt,
		};
	};
	return {
		logIn: async (credentials, logger) => {
			const user = await findUserByName(options.sql, credentials.name);
			const attempt = await reserveLoginAttempt(
				options.sql,
				credentials.name,
				options.now(),
			);
			if (!attempt.allowed) {
				await recordFailure(
					{
						result: "login_failed",
						user: user === undefined ? null : user.id,
						reason: "throttled",
					},
					logger,
				);
				return {
					loggedIn: false,
					reason: "throttled",
					retryAfterMs: attempt.retryAfterMs,
				};
			}
			if (user === undefined) {
				await verifyAgainstNoUser(credentials.password);
				return failed(
					{ result: "login_failed", user: null, reason: "unknown_user" },
					logger,
				);
			}
			if (
				!(await Bun.password.verify(
					credentials.password.reveal(),
					user.passwordHash,
				))
			)
				return failed(
					{ result: "login_failed", user: user.id, reason: "wrong_password" },
					logger,
				);
			return openSession(user, credentials.name, logger);
		},
		authenticate: async (sessionToken) => {
			const [row] = await options.sql`
				SELECT session.user_id, account.name, session.expires_at
				FROM core.sessions session
				JOIN core.users account ON account.id = session.user_id
				WHERE session.token_hash = ${sessionTokenHash(sessionToken)}`;
			if (row === undefined)
				return { authenticated: false, reason: "unknown_session" };
			const found = sessionRow.parse(row);
			if (found.expires_at <= options.now())
				return { authenticated: false, reason: "expired_session" };
			return {
				authenticated: true,
				actor: { kind: "user", id: found.user_id },
				user: { id: found.user_id, name: found.name },
				csrfToken: csrfTokenOf(sessionToken),
				expiresAt: found.expires_at,
			};
		},
		logOut: async (sessionToken) => {
			await options.sql`
				DELETE FROM core.sessions WHERE token_hash = ${sessionTokenHash(sessionToken)}`;
		},
	};
}

export const removeExpiredSessions = defineCronJob({
	name: "removeExpiredSessions",
	schedule: "0 * * * *",
	maxAttempts: 3,
	run: async (_job, ctx) => {
		await ctx.sql`
			DELETE FROM core.sessions
			WHERE id IN (
				SELECT id FROM core.sessions
				WHERE expires_at <= ${ctx.now()}
				ORDER BY expires_at
				LIMIT ${MOST_REMOVED_PER_RUN}
				FOR UPDATE SKIP LOCKED
			)`;
	},
});
