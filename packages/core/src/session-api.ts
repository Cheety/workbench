import { timingSafeEqual } from "node:crypto";
import type { Actor } from "@workbench/sdk";
import { z } from "zod";
import { type ApiRequest, limitedText } from "./api-request.ts";
import { Secret } from "./config.ts";
import { parseJsonText } from "./json-text.ts";
import {
	REFUSED_LOGIN_CODES,
	UNREADABLE_CREDENTIALS_CODE,
} from "./login-problems.ts";
import {
	type Problem,
	problemResponse,
	REQUEST_PROBLEMS,
} from "./problem-details.ts";
import {
	type LogInResult,
	type OpenedSession,
	SESSION_LIFETIME_MS,
	type Sessions,
} from "./sessions.ts";
import { loginPasswordSchema, userNameSchema } from "./users.ts";

export const SESSION_PATH = "/api/session";

export const SESSION_COOKIE = "__Host-workbench-session";

export const CSRF_TOKEN_HEADER = "X-CSRF-Token";

const JSON_MEDIA_TYPE = "application/json";

const SESSION_METHODS = ["GET", "POST", "DELETE"] as const;

const SAFE_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD"]);

const SESSION_METHOD_NOT_ALLOWED: Problem = {
	...REQUEST_PROBLEMS.method_not_allowed,
	detail: `the session only accepts ${SESSION_METHODS.join(", ")}`,
};

const NO_VALID_SESSION: Problem = {
	...REQUEST_PROBLEMS.unauthenticated,
	detail: "the request needs a valid session cookie",
};

type RefusedLogin = Extract<LogInResult, { readonly loggedIn: false }>;

export const credentialsSchema = z.object({
	name: userNameSchema,
	password: loginPasswordSchema,
});

export const openedSessionSchema = z.object({
	user: z.object({ id: z.string(), name: z.string() }),
	isInstanceAdmin: z
		.boolean()
		.describe(
			"Whether the user is an instance admin; the shell offers the plugin administration only then.",
		),
	csrfToken: z.string(),
	expiresAt: z.iso.datetime(),
});

export type SessionAnswering = {
	readonly sessions: Sessions;
	readonly isInstanceAdmin: (actor: Actor) => boolean;
};

export type SessionRequest = Omit<ApiRequest, "path">;

export type SessionCaller =
	| {
			readonly authenticated: true;
			readonly actor: Actor;
			readonly session: OpenedSession;
	  }
	| { readonly authenticated: false; readonly response: Response };

export function sessionTokenOf(request: Request): string | undefined {
	const header = request.headers.get("Cookie");
	if (header === null) return undefined;
	return new Bun.CookieMap(header).get(SESSION_COOKIE) ?? undefined;
}

export async function answerSessionRequest(
	api: SessionAnswering,
	incoming: SessionRequest,
): Promise<Response> {
	const { request, correlationId } = incoming;
	switch (request.method) {
		case "GET":
			return showSession(api, incoming);
		case "POST":
			return logIn(api, incoming);
		case "DELETE":
			return logOut(api.sessions, incoming);
		default: {
			const response = problemResponse(
				SESSION_METHOD_NOT_ALLOWED,
				correlationId,
			);
			response.headers.set("Allow", SESSION_METHODS.join(", "));
			return response;
		}
	}
}

export async function authenticateSession(
	sessions: Sessions,
	sessionToken: string,
	{ request, correlationId, logger }: SessionRequest,
): Promise<SessionCaller> {
	const authentication = await sessions.authenticate(sessionToken);
	if (!authentication.authenticated) {
		logger.warn("request not authenticated", {
			reason: authentication.reason,
		});
		const response = problemResponse(NO_VALID_SESSION, correlationId);
		response.headers.set("Set-Cookie", removedSessionCookie());
		return { authenticated: false, response };
	}
	if (
		!SAFE_METHODS.has(request.method) &&
		!isCsrfTokenOf(authentication, request.headers.get(CSRF_TOKEN_HEADER))
	) {
		logger.warn("request refused", { reason: "invalid_csrf_token" });
		return {
			authenticated: false,
			response: problemResponse(
				REQUEST_PROBLEMS.invalid_csrf_token,
				correlationId,
			),
		};
	}
	return {
		authenticated: true,
		actor: authentication.actor,
		session: authentication,
	};
}

function missingSession({ correlationId, logger }: SessionRequest): Response {
	logger.warn("request not authenticated", { reason: "missing_session" });
	return problemResponse(NO_VALID_SESSION, correlationId);
}

async function showSession(
	api: SessionAnswering,
	incoming: SessionRequest,
): Promise<Response> {
	const sessionToken = sessionTokenOf(incoming.request);
	if (sessionToken === undefined) return missingSession(incoming);
	const caller = await authenticateSession(
		api.sessions,
		sessionToken,
		incoming,
	);
	if (!caller.authenticated) return caller.response;
	return sessionResponse(caller.session, api.isInstanceAdmin);
}

async function logOut(
	sessions: Sessions,
	incoming: SessionRequest,
): Promise<Response> {
	const sessionToken = sessionTokenOf(incoming.request);
	if (sessionToken === undefined) return missingSession(incoming);
	const caller = await authenticateSession(sessions, sessionToken, incoming);
	if (!caller.authenticated) return caller.response;
	await sessions.logOut(sessionToken);
	incoming.logger.info("user logged out", { user: caller.session.user.id });
	return new Response(null, {
		status: 204,
		headers: { "Set-Cookie": removedSessionCookie() },
	});
}

function sessionCookie(value: string, maxAgeS: number): string {
	return new Bun.Cookie(SESSION_COOKIE, value, {
		path: "/",
		maxAge: maxAgeS,
		secure: true,
		httpOnly: true,
		sameSite: "strict",
	}).serialize();
}

export function openedSessionCookie(sessionToken: Secret): string {
	return sessionCookie(sessionToken.reveal(), SESSION_LIFETIME_MS / 1000);
}

function removedSessionCookie(): string {
	return sessionCookie("", 0);
}

function isCsrfTokenOf(session: OpenedSession, given: string | null): boolean {
	if (given === null) return false;
	const expected = Buffer.from(session.csrfToken);
	const actual = Buffer.from(given);
	return (
		expected.byteLength === actual.byteLength &&
		timingSafeEqual(expected, actual)
	);
}

export function isJson(request: Request): boolean {
	const contentType = request.headers.get("Content-Type");
	if (contentType === null) return false;
	const [mediaType = ""] = contentType.split(";");
	return mediaType.trim().toLowerCase() === JSON_MEDIA_TYPE;
}

async function logIn(
	{ sessions, isInstanceAdmin }: SessionAnswering,
	{ request, correlationId, logger }: SessionRequest,
): Promise<Response> {
	if (!isJson(request))
		return problemResponse(
			REQUEST_PROBLEMS.unsupported_media_type,
			correlationId,
		);
	const body = await limitedText(request);
	switch (body.kind) {
		case "too_large":
			return problemResponse(REQUEST_PROBLEMS.body_too_large, correlationId);
		case "not_utf8":
			return problemResponse(
				REQUEST_PROBLEMS[UNREADABLE_CREDENTIALS_CODE],
				correlationId,
			);
		case "read":
			break;
	}
	const json = parseJsonText(body.text);
	const given = credentialsSchema.safeParse(
		json.parsed ? json.value : undefined,
	);
	if (!given.success)
		return problemResponse(
			REQUEST_PROBLEMS[UNREADABLE_CREDENTIALS_CODE],
			correlationId,
		);
	const result = await sessions.logIn(
		{ name: given.data.name, password: new Secret(given.data.password) },
		logger,
	);
	if (!result.loggedIn) return refusedLogin(result, correlationId);
	const response = sessionResponse(result, isInstanceAdmin);
	response.headers.set("Set-Cookie", openedSessionCookie(result.sessionToken));
	return response;
}

function refusedLogin(result: RefusedLogin, correlationId: string): Response {
	const response = problemResponse(
		REQUEST_PROBLEMS[REFUSED_LOGIN_CODES[result.reason]],
		correlationId,
	);
	return "retryAfterMs" in result
		? withRetryAfter(response, result.retryAfterMs)
		: response;
}

export function sessionResponse(
	session: OpenedSession,
	isInstanceAdmin: (actor: Actor) => boolean,
): Response {
	const body: z.infer<typeof openedSessionSchema> = {
		user: session.user,
		isInstanceAdmin: isInstanceAdmin({ kind: "user", id: session.user.id }),
		csrfToken: session.csrfToken,
		expiresAt: session.expiresAt.toISOString(),
	};
	return Response.json(body, { headers: { "Cache-Control": "no-store" } });
}

export function withRetryAfter(
	response: Response,
	retryAfterMs: number,
): Response {
	response.headers.set(
		"Retry-After",
		String(Math.max(1, Math.ceil(retryAfterMs / 1000))),
	);
	return response;
}
