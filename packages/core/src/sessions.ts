import {
	type Actor,
	type ActorId,
	actorId,
	defineCronJob,
} from "@workbench/sdk";
import type { SQL } from "bun";
import { z } from "zod";
import { actorIdSchema } from "./actor-id.ts";
import {
	type LoginFailure,
	type LoginOutcome,
	recordLoginAuditEntry,
} from "./audit.ts";
import { Secret } from "./config.ts";
import {
	findRedeemableInvitation,
	type InvitationRefusal,
	markInvitationRedeemed,
	reserveRedemptionAttempt,
} from "./invitations.ts";
import type { Logger } from "./logger.ts";
import { forgetFailedLogins, reserveLoginAttempt } from "./login-throttle.ts";
import { grantMembership } from "./memberships.ts";
import {
	createUserForOidcIdentity,
	findUserByOidcIdentity,
	findUserNameOfOidcIdentity,
	type OidcIdentity,
	type OidcProfile,
} from "./oidc-identities.ts";
import {
	checkPassword,
	findUserByName,
	hashPassword,
	insertHashedUser,
} from "./users.ts";

export const SESSION_TOKEN_PREFIX = "wbs_";

const SESSION_TOKEN_BYTES = 32;

export const SESSION_LIFETIME_MS = 12 * 60 * 60 * 1000;

const MOST_REMOVED_PER_RUN = 10_000;

const CSRF_TOKEN_CONTEXT = "workbench-csrf:";

const PASSWORD_OF_NO_USER = "workbench: no user has this name";

const PASSWORD_CHECKS_RETRY_AFTER_MS = 1000;

export type PasswordCheckLimits = {
	readonly running: number;
	readonly waiting: number;
};

export type PasswordChecks = {
	readonly verify: (password: string, hash: string) => Promise<boolean>;
	readonly hash: (password: string) => Promise<string>;
	/**
	 * Hashes once, when the sessions are created, what a login under an
	 * unknown name is checked against; at the cost of `hash`, so that it takes
	 * as long as one under a known name.
	 */
	readonly hashOfNoUser: () => Promise<string>;
	readonly limits: PasswordCheckLimits;
};

export const PASSWORD_CHECK_LIMITS: PasswordCheckLimits = {
	running: 4,
	waiting: 64,
};

/**
 * The password checks of every instance: Argon2id at 64 MiB, 2 passes and
 * 1 thread, for known and unknown names alike (ADR-0025).
 */
export const ARGON2ID_PASSWORD_CHECKS: PasswordChecks = {
	verify: (password, hash) => Bun.password.verify(password, hash),
	hash: hashPassword,
	hashOfNoUser: () => hashPassword(PASSWORD_OF_NO_USER),
	limits: PASSWORD_CHECK_LIMITS,
};

export type Credentials = {
	readonly name: string;
	readonly password: Secret;
};

export type SessionUser = {
	readonly id: ActorId;
	readonly name: string;
};

export type OpenedSession = {
	readonly user: SessionUser;
	readonly csrfToken: string;
	readonly expiresAt: Date;
};

type OpenedSessionWithToken = OpenedSession & {
	readonly sessionToken: Secret;
};

type SessionEntry = {
	readonly user: SessionUser;
	readonly isNewUser: boolean;
};

export type LogInResult =
	| ({ readonly loggedIn: true } & OpenedSessionWithToken)
	| { readonly loggedIn: false; readonly reason: "invalid_credentials" }
	| {
			readonly loggedIn: false;
			readonly reason: "throttled" | "too_many_password_checks";
			readonly retryAfterMs: number;
	  };

export type OidcLogInResult =
	| ({ readonly loggedIn: true } & OpenedSessionWithToken)
	| { readonly loggedIn: false; readonly reason: OidcUserRefusal };

export type OidcUserRefusal =
	| "user_name_taken"
	| "no_user_name"
	| "deactivated_user";

export type UntrustedOidcResponse = "invalid_state" | "invalid_token_response";

type LoggedLoginFailure =
	| Exclude<LoginFailure, "invalid_oidc_response" | "invalid_invitation">
	| UntrustedOidcResponse
	| InvitationRefusal
	| "redemption_throttled";

const AUDITED_LOGIN_FAILURES: Record<LoggedLoginFailure, LoginFailure> = {
	unknown_user: "unknown_user",
	wrong_password: "wrong_password",
	throttled: "throttled",
	invalid_state: "invalid_oidc_response",
	invalid_token_response: "invalid_oidc_response",
	user_name_taken: "user_name_taken",
	no_user_name: "no_user_name",
	unknown_invitation: "invalid_invitation",
	invitation_redeemed: "invalid_invitation",
	invitation_revoked: "invalid_invitation",
	invitation_expired: "invalid_invitation",
	workspace_not_found: "invalid_invitation",
	redemption_throttled: "throttled",
	deactivated_user: "deactivated_user",
};

export type InvitedUser = {
	readonly token: Secret;
	readonly name: string;
	readonly password: Secret;
};

export type InvitationRedemptionRefusal =
	| "invalid_invitation"
	| "user_name_taken";

export type InvitationRedemptionResult =
	| ({ readonly loggedIn: true } & OpenedSessionWithToken)
	| {
			readonly loggedIn: false;
			readonly reason: InvitationRedemptionRefusal;
	  }
	| {
			readonly loggedIn: false;
			readonly reason: "redemption_throttled" | "too_many_password_checks";
			readonly retryAfterMs: number;
	  };

export type RejectedSessionReason =
	| "unknown_session"
	| "expired_session"
	| "deactivated_user";

export type SessionAuthentication =
	| ({ readonly authenticated: true; readonly actor: Actor } & OpenedSession)
	| { readonly authenticated: false; readonly reason: RejectedSessionReason };

export type Sessions = {
	logIn(credentials: Credentials, logger: Logger): Promise<LogInResult>;
	logInWithOidcIdentity(
		identity: OidcIdentity,
		profile: OidcProfile,
		logger: Logger,
	): Promise<OidcLogInResult>;
	refuseOidcResponse(
		reason: UntrustedOidcResponse,
		logger: Logger,
	): Promise<void>;
	redeemInvitation(
		invited: InvitedUser,
		logger: Logger,
	): Promise<InvitationRedemptionResult>;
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
	user_id: actorIdSchema,
	name: z.string(),
	expires_at: z.date(),
	deactivated_at: z.date().nullable(),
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

type BoundedPasswordWork<Value> =
	| { readonly done: true; readonly value: Value }
	| { readonly done: false };

type PasswordWorkBound = <Value>(
	work: () => Promise<Value>,
) => Promise<BoundedPasswordWork<Value>>;

function boundedPasswordWork(limits: PasswordCheckLimits): PasswordWorkBound {
	let running = 0;
	const waiting: (() => void)[] = [];
	const release = () => {
		const next = waiting.shift();
		if (next === undefined) running -= 1;
		else next();
	};
	return async (work) => {
		if (running < limits.running) running += 1;
		else if (waiting.length < limits.waiting)
			await new Promise<void>((resolve) => waiting.push(resolve));
		else return { done: false };
		try {
			return { done: true, value: await work() };
		} finally {
			release();
		}
	};
}

export function createSessions(options: SessionsOptions): Promise<Sessions> {
	return createSessionsWithPasswordChecks(options, ARGON2ID_PASSWORD_CHECKS);
}

export async function createSessionsWithPasswordChecks(
	options: SessionsOptions,
	passwordChecks: PasswordChecks,
): Promise<Sessions> {
	const hashOfNoUser = await passwordChecks.hashOfNoUser();
	const bounded = boundedPasswordWork(passwordChecks.limits);
	const audit = (sql: SQL, outcome: LoginOutcome, occurredAt: Date) =>
		recordLoginAuditEntry(sql, { id: options.newId(), occurredAt, outcome });
	const recordFailedLogin = async (
		user: ActorId | null,
		reason: LoggedLoginFailure,
		logger: Logger,
	): Promise<void> => {
		await audit(
			options.sql,
			{ result: "login_failed", user, reason: AUDITED_LOGIN_FAILURES[reason] },
			options.now(),
		);
		logger.warn("login failed", {
			reason,
			...(user === null ? {} : { user }),
		});
	};
	const refuseCredentials = async (
		user: ActorId | null,
		reason: "unknown_user" | "wrong_password" | "deactivated_user",
		logger: Logger,
	): Promise<LogInResult> => {
		await recordFailedLogin(user, reason, logger);
		return { loggedIn: false, reason: "invalid_credentials" };
	};
	const startSession = async (
		transaction: SQL,
		user: SessionUser,
		createdAt: Date,
	): Promise<OpenedSessionWithToken> => {
		const expiresAt = new Date(createdAt.getTime() + SESSION_LIFETIME_MS);
		const sessionToken = options.newSessionToken();
		await transaction`
			INSERT INTO core.sessions (id, user_id, token_hash, created_at, expires_at)
			VALUES (${options.newId()}, ${user.id}, ${sessionTokenHash(sessionToken.reveal())}, ${createdAt}, ${expiresAt})`;
		await audit(transaction, { result: "logged_in", user: user.id }, createdAt);
		return {
			sessionToken,
			user: { id: user.id, name: user.name },
			csrfToken: csrfTokenOf(sessionToken.reveal()),
			expiresAt,
		};
	};
	const openSession = async <Refusal extends string = never>(
		logger: Logger,
		enter: (
			transaction: SQL,
			enteredAt: Date,
		) => Promise<SessionEntry | NoInfer<Refusal>>,
	): Promise<OpenedSessionWithToken | Refusal> => {
		const opened = await options.sql.begin(async (transaction) => {
			const enteredAt = options.now();
			const entry = await enter(transaction, enteredAt);
			if (typeof entry === "string") return entry;
			return {
				entry,
				session: await startSession(transaction, entry.user, enteredAt),
			};
		});
		if (typeof opened === "string") return opened;
		const { entry, session } = opened;
		if (entry.isNewUser) logger.info("user created", { user: entry.user.id });
		logger.info("user logged in", { user: entry.user.id });
		return session;
	};
	const openSessionForNewOidcUser = async (
		identity: OidcIdentity,
		name: string,
		logger: Logger,
	): Promise<OidcLogInResult> => {
		const opened = await openSession<"user_name_taken">(
			logger,
			async (transaction, createdAt) => {
				const creation = await createUserForOidcIdentity(transaction, {
					identity,
					name,
					id: actorId(options.newId()),
					createdAt,
				});
				if (creation.outcome === "user_name_taken") return creation.outcome;
				const isNewUser = creation.outcome === "created";
				if (isNewUser)
					await audit(
						transaction,
						{ result: "user_created", user: creation.user.id },
						createdAt,
					);
				return { user: creation.user, isNewUser };
			},
		);
		if (typeof opened === "string") {
			await recordFailedLogin(null, opened, logger);
			return { loggedIn: false, reason: opened };
		}
		return { loggedIn: true, ...opened };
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
				await recordFailedLogin(
					user === undefined ? null : user.id,
					"throttled",
					logger,
				);
				return {
					loggedIn: false,
					reason: "throttled",
					retryAfterMs: attempt.retryAfterMs,
				};
			}
			const check = await bounded(() =>
				passwordChecks.verify(
					credentials.password.reveal(),
					user?.passwordHash ?? hashOfNoUser,
				),
			);
			if (!check.done) {
				logger.warn("login failed", {
					reason: "too_many_password_checks",
					...(user === undefined ? {} : { user: user.id }),
				});
				return {
					loggedIn: false,
					reason: "too_many_password_checks",
					retryAfterMs: PASSWORD_CHECKS_RETRY_AFTER_MS,
				};
			}
			if (user === undefined)
				return refuseCredentials(null, "unknown_user", logger);
			if (user.passwordHash === null || !check.value)
				return refuseCredentials(user.id, "wrong_password", logger);
			if (user.isDeactivated)
				return refuseCredentials(user.id, "deactivated_user", logger);
			const opened = await openSession(logger, async (transaction) => {
				await forgetFailedLogins(transaction, credentials.name);
				return { user, isNewUser: false };
			});
			return { loggedIn: true, ...opened };
		},
		logInWithOidcIdentity: async (identity, profile, logger) => {
			const user = await findUserByOidcIdentity(options.sql, identity);
			if (user?.isDeactivated === true) {
				await recordFailedLogin(user.id, "deactivated_user", logger);
				return { loggedIn: false, reason: "deactivated_user" };
			}
			if (user !== undefined) {
				const opened = await openSession(logger, async () => ({
					user,
					isNewUser: false,
				}));
				return { loggedIn: true, ...opened };
			}
			const name = findUserNameOfOidcIdentity(identity, profile);
			if (name === undefined) {
				await recordFailedLogin(null, "no_user_name", logger);
				return { loggedIn: false, reason: "no_user_name" };
			}
			return openSessionForNewOidcUser(identity, name, logger);
		},
		refuseOidcResponse: (reason, logger) =>
			recordFailedLogin(null, reason, logger),
		redeemInvitation: async (invited, logger) => {
			checkPassword(invited.password);
			const found = await findRedeemableInvitation(
				options.sql,
				invited.token,
				options.now(),
				"none",
			);
			if (!found.redeemable) {
				await recordFailedLogin(null, found.reason, logger);
				return { loggedIn: false, reason: "invalid_invitation" };
			}
			const attempt = await reserveRedemptionAttempt(
				options.sql,
				found.invitation.id,
				options.now(),
			);
			if (!attempt.allowed) {
				await recordFailedLogin(null, "redemption_throttled", logger);
				return {
					loggedIn: false,
					reason: "redemption_throttled",
					retryAfterMs: attempt.retryAfterMs,
				};
			}
			const hashed = await bounded(() =>
				passwordChecks.hash(invited.password.reveal()),
			);
			if (!hashed.done) {
				logger.warn("login failed", { reason: "too_many_password_checks" });
				return {
					loggedIn: false,
					reason: "too_many_password_checks",
					retryAfterMs: PASSWORD_CHECKS_RETRY_AFTER_MS,
				};
			}
			const passwordHash = hashed.value;
			const opened = await openSession<InvitationRefusal | "user_name_taken">(
				logger,
				async (transaction, redeemedAt) => {
					const locked = await findRedeemableInvitation(
						transaction,
						invited.token,
						redeemedAt,
						"update",
					);
					if (!locked.redeemable) return locked.reason;
					const { invitation } = locked;
					const user = { id: actorId(options.newId()), name: invited.name };
					const creation = await insertHashedUser(transaction, {
						...user,
						passwordHash,
						createdAt: redeemedAt,
					});
					if (creation === "user_name_taken") return creation;
					await markInvitationRedeemed(transaction, {
						invitation: invitation.id,
						user: user.id,
						redeemedAt,
					});
					await grantMembership(transaction, {
						workspace: invitation.workspace,
						actor: { kind: "user", id: user.id },
						role: invitation.role,
						createdAt: redeemedAt,
					});
					await audit(
						transaction,
						{ result: "user_created", user: user.id },
						redeemedAt,
					);
					return { user, isNewUser: true };
				},
			);
			if (typeof opened === "string") {
				await recordFailedLogin(null, opened, logger);
				return {
					loggedIn: false,
					reason: opened === "user_name_taken" ? opened : "invalid_invitation",
				};
			}
			return { loggedIn: true, ...opened };
		},
		authenticate: async (sessionToken) => {
			const [row] = await options.sql`
				SELECT session.user_id, users.name, session.expires_at, users.deactivated_at
				FROM core.sessions session
				JOIN core.users users ON users.id = session.user_id
				WHERE session.token_hash = ${sessionTokenHash(sessionToken)}`;
			if (row === undefined)
				return { authenticated: false, reason: "unknown_session" };
			const found = sessionRow.parse(row);
			if (found.expires_at <= options.now())
				return { authenticated: false, reason: "expired_session" };
			if (found.deactivated_at !== null)
				return { authenticated: false, reason: "deactivated_user" };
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
	schedule: "*/5 * * * *",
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
