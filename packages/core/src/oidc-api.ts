import { timingSafeEqual } from "node:crypto";
import type { ApiRequest } from "./api-request.ts";
import { OIDC_CALLBACK_PATH, OIDC_LOGIN_PATH } from "./config.ts";
import type {
	OidcLoginChecks,
	OidcProvider,
	OidcProviderFailure,
} from "./oidc-provider.ts";
import {
	type Problem,
	problemResponse,
	REQUEST_PROBLEMS,
} from "./problem-details.ts";
import { openedSessionCookie } from "./session-api.ts";
import type { OidcUserRefusal, Sessions } from "./sessions.ts";

export const OIDC_LOGIN_COOKIE = "__Host-workbench-oidc-login";

const LOGIN_LIFETIME_S = 10 * 60;

const LOGIN_SECRET_BYTES = 32;

const LOGIN_SECRET = `([A-Za-z0-9_-]{${Math.ceil((LOGIN_SECRET_BYTES * 4) / 3)}})`;

const LOGIN_COOKIE_VALUE = new RegExp(
	`^${LOGIN_SECRET}\\.${LOGIN_SECRET}\\.${LOGIN_SECRET}$`,
);

const LOGGED_IN_LOCATION = "/";

const SEE_OTHER_STATUS = 303;

const OIDC_METHOD = "GET";

const OIDC_METHOD_NOT_ALLOWED: Problem = {
	...REQUEST_PROBLEMS.method_not_allowed,
	detail: "the login through the OIDC provider only accepts GET",
};

const REFUSED_OIDC_USERS: Record<OidcUserRefusal, Problem> = {
	user_name_taken: REQUEST_PROBLEMS.oidc_user_name_taken,
	no_user_name: REQUEST_PROBLEMS.oidc_user_name_missing,
	deactivated_user: REQUEST_PROBLEMS.user_deactivated,
};

export type OidcLogInSetup = {
	readonly provider: OidcProvider;
	readonly newLoginChecks: () => OidcLoginChecks;
};

export function newOidcLoginChecks(
	randomBytes: (length: number) => Uint8Array,
): OidcLoginChecks {
	const secret = () =>
		Buffer.from(randomBytes(LOGIN_SECRET_BYTES)).toString("base64url");
	return { state: secret(), nonce: secret(), codeVerifier: secret() };
}

export function isOidcPath(path: string): boolean {
	return path === OIDC_LOGIN_PATH || path === OIDC_CALLBACK_PATH;
}

export async function answerOidcRequest(
	oidc: OidcLogInSetup,
	sessions: Sessions,
	incoming: ApiRequest,
): Promise<Response> {
	if (incoming.request.method !== OIDC_METHOD) {
		const response = problemResponse(
			OIDC_METHOD_NOT_ALLOWED,
			incoming.correlationId,
		);
		response.headers.set("Allow", OIDC_METHOD);
		return response;
	}
	return incoming.path === OIDC_LOGIN_PATH
		? startLogin(oidc, incoming)
		: completeLogin(oidc, sessions, incoming);
}

function loginCookie(value: string, maxAgeS: number): string {
	return new Bun.Cookie(OIDC_LOGIN_COOKIE, value, {
		path: "/",
		maxAge: maxAgeS,
		secure: true,
		httpOnly: true,
		sameSite: "lax",
	}).serialize();
}

function removedLoginCookie(): string {
	return loginCookie("", 0);
}

function redirect(location: string, cookies: readonly string[]): Response {
	const response = new Response(null, {
		status: SEE_OTHER_STATUS,
		headers: { Location: location, "Cache-Control": "no-store" },
	});
	for (const cookie of cookies) response.headers.append("Set-Cookie", cookie);
	return response;
}

async function startLogin(
	oidc: OidcLogInSetup,
	{ correlationId, logger }: ApiRequest,
): Promise<Response> {
	const checks = oidc.newLoginChecks();
	const redirection = await oidc.provider.authorizationRedirect(checks);
	if (!redirection.found) {
		return providerFailed(redirection.reason, { correlationId, logger });
	}
	return redirect(redirection.url.href, [
		loginCookie(
			`${checks.state}.${checks.nonce}.${checks.codeVerifier}`,
			LOGIN_LIFETIME_S,
		),
	]);
}

function checksOf(request: Request): OidcLoginChecks | undefined {
	const header = request.headers.get("Cookie");
	if (header === null) return undefined;
	const value = new Bun.CookieMap(header).get(OIDC_LOGIN_COOKIE);
	const parts = value === null ? null : LOGIN_COOKIE_VALUE.exec(value);
	if (parts === null) return undefined;
	const [, state = "", nonce = "", codeVerifier = ""] = parts;
	return { state, nonce, codeVerifier };
}

function isSameText(expected: string, given: string | null): boolean {
	if (given === null) return false;
	const left = Buffer.from(expected);
	const right = Buffer.from(given);
	return left.byteLength === right.byteLength && timingSafeEqual(left, right);
}

function providerFailed(
	reason: OidcProviderFailure,
	{ correlationId, logger }: Pick<ApiRequest, "correlationId" | "logger">,
): Response {
	logger.warn("oidc provider failed", { reason });
	return problemResponse(REQUEST_PROBLEMS.oidc_provider_failed, correlationId);
}

function withLoginCookieRemoved(response: Response): Response {
	response.headers.append("Set-Cookie", removedLoginCookie());
	return response;
}

function loginRefused(
	problem: Problem,
	correlationId: ApiRequest["correlationId"],
): Response {
	return withLoginCookieRemoved(problemResponse(problem, correlationId));
}

async function completeLogin(
	oidc: OidcLogInSetup,
	sessions: Sessions,
	{ request, correlationId, logger }: ApiRequest,
): Promise<Response> {
	const parameters = new URL(request.url).searchParams;
	const checks = checksOf(request);
	if (
		checks === undefined ||
		!isSameText(checks.state, parameters.get("state"))
	) {
		await sessions.refuseOidcResponse("invalid_state", logger);
		return loginRefused(REQUEST_PROBLEMS.invalid_oidc_response, correlationId);
	}
	const identification = await oidc.provider.identify(parameters, checks);
	if (!identification.identified) {
		if (identification.reason === "invalid_token_response") {
			await sessions.refuseOidcResponse("invalid_token_response", logger);
			return loginRefused(
				REQUEST_PROBLEMS.invalid_oidc_response,
				correlationId,
			);
		}
		return withLoginCookieRemoved(
			providerFailed(identification.reason, { correlationId, logger }),
		);
	}
	const result = await sessions.logInWithOidcIdentity(
		identification.identity,
		identification.profile,
		logger,
	);
	if (!result.loggedIn)
		return loginRefused(REFUSED_OIDC_USERS[result.reason], correlationId);
	return redirect(LOGGED_IN_LOCATION, [
		openedSessionCookie(result.sessionToken),
		removedLoginCookie(),
	]);
}
