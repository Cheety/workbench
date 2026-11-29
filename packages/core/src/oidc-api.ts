import { timingSafeEqual } from "node:crypto";
import { OIDC_CALLBACK_PATH } from "./config.ts";
import type { ApiRequest } from "./http-api.ts";
import type { OidcLoginChecks, OidcProvider } from "./oidc-provider.ts";
import {
	type Problem,
	problemResponse,
	REQUEST_PROBLEMS,
} from "./problem-details.ts";
import { openedSessionCookie } from "./session-api.ts";
import type { Sessions } from "./sessions.ts";

export const OIDC_LOGIN_PATH = "/api/session/oidc";

export const OIDC_LOGIN_COOKIE = "__Host-workbench-oidc-login";

const LOGIN_LIFETIME_S = 10 * 60;

const LOGIN_SECRET_BYTES = 32;

const LOGIN_COOKIE_VALUE =
	/^([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/;

const LOGGED_IN_LOCATION = "/";

const OIDC_METHOD = "GET";

const OIDC_METHOD_NOT_ALLOWED: Problem = {
	...REQUEST_PROBLEMS.method_not_allowed,
	detail: "the login through the OIDC provider only accepts GET",
};

export type OidcLogin = {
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
	oidc: OidcLogin,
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

function redirect(location: string, cookies: readonly string[]): Response {
	const response = new Response(null, {
		status: 303,
		headers: { Location: location, "Cache-Control": "no-store" },
	});
	for (const cookie of cookies) response.headers.append("Set-Cookie", cookie);
	return response;
}

async function startLogin(
	oidc: OidcLogin,
	{ correlationId, logger }: ApiRequest,
): Promise<Response> {
	const checks = oidc.newLoginChecks();
	const redirection = await oidc.provider.authorizationRedirect(checks);
	if (!redirection.found) {
		logger.warn("oidc provider failed", { reason: redirection.reason });
		return problemResponse(
			REQUEST_PROBLEMS.oidc_provider_failed,
			correlationId,
		);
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

function withLoginCookieRemoved(response: Response): Response {
	response.headers.append("Set-Cookie", loginCookie("", 0));
	return response;
}

async function completeLogin(
	oidc: OidcLogin,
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
		return withLoginCookieRemoved(
			problemResponse(REQUEST_PROBLEMS.invalid_oidc_response, correlationId),
		);
	}
	const identification = await oidc.provider.identify(parameters, checks);
	if (!identification.identified) {
		if (identification.reason === "invalid_token_response") {
			await sessions.refuseOidcResponse("invalid_token_response", logger);
			return withLoginCookieRemoved(
				problemResponse(REQUEST_PROBLEMS.invalid_oidc_response, correlationId),
			);
		}
		logger.warn("oidc provider failed", { reason: identification.reason });
		return withLoginCookieRemoved(
			problemResponse(REQUEST_PROBLEMS.oidc_provider_failed, correlationId),
		);
	}
	const result = await sessions.logInWithOidcIdentity(
		identification.identity,
		logger,
	);
	if (!result.loggedIn)
		return withLoginCookieRemoved(
			problemResponse(REQUEST_PROBLEMS.oidc_identity_not_linked, correlationId),
		);
	return redirect(LOGGED_IN_LOCATION, [
		openedSessionCookie(result.sessionToken),
		loginCookie("", 0),
	]);
}
