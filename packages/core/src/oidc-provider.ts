import * as client from "openid-client";
import type { OidcConfig } from "./config.ts";
import type { OidcIdentity, OidcProfile } from "./oidc-identities.ts";

const SCOPE = "openid profile email";

const CODE_CHALLENGE_METHOD = "S256";

const UNTRUSTED_TOKEN_RESPONSE_CODES: ReadonlySet<string> = new Set([
	"OAUTH_JWT_CLAIM_COMPARISON_FAILED",
	"OAUTH_JWT_TIMESTAMP_CHECK_FAILED",
	"OAUTH_KEY_SELECTION_FAILED",
	"OAUTH_INVALID_RESPONSE",
	"OAUTH_PARSE_ERROR",
	"OAUTH_JSON_ATTRIBUTE_COMPARISON_FAILED",
]);

export type OidcFetch = (url: string, init: RequestInit) => Promise<Response>;

export type OidcProviderConnection = {
	readonly fetch: OidcFetch;
	readonly timeoutMs: number;
};

export type OidcLoginChecks = {
	readonly state: string;
	readonly nonce: string;
	readonly codeVerifier: string;
};

export type OidcProviderFailure = "provider_unreachable" | "provider_error";

type OidcIdentificationFailure = "invalid_token_response" | OidcProviderFailure;

export type AuthorizationRedirect =
	| { readonly found: true; readonly url: URL }
	| { readonly found: false; readonly reason: OidcProviderFailure };

export type OidcIdentification =
	| {
			readonly identified: true;
			readonly identity: OidcIdentity;
			readonly profile: OidcProfile;
	  }
	| {
			readonly identified: false;
			readonly reason: OidcIdentificationFailure;
	  };

export type OidcProvider = {
	authorizationRedirect(
		checks: OidcLoginChecks,
	): Promise<AuthorizationRedirect>;
	identify(
		callbackParameters: URLSearchParams,
		checks: OidcLoginChecks,
	): Promise<OidcIdentification>;
};

class OidcProviderUnreachableError extends Error {
	constructor(cause: unknown) {
		super("the OIDC provider cannot be reached", { cause });
		this.name = "OidcProviderUnreachableError";
	}
}

function isUnreachable(error: unknown): boolean {
	return (
		error instanceof OidcProviderUnreachableError ||
		(error instanceof client.ClientError &&
			error.cause instanceof OidcProviderUnreachableError)
	);
}

function providerFailureOf(error: unknown): OidcProviderFailure {
	if (isUnreachable(error)) return "provider_unreachable";
	if (
		error instanceof client.ClientError ||
		error instanceof client.ResponseBodyError ||
		error instanceof client.AuthorizationResponseError ||
		error instanceof client.WWWAuthenticateChallengeError
	)
		return "provider_error";
	throw error;
}

function textClaim(value: unknown): string | null {
	return typeof value === "string" ? value : null;
}

function identificationFailureOf(error: unknown): OidcIdentificationFailure {
	if (
		error instanceof client.ClientError &&
		!isUnreachable(error) &&
		error.code !== undefined &&
		UNTRUSTED_TOKEN_RESPONSE_CODES.has(error.code)
	)
		return "invalid_token_response";
	return providerFailureOf(error);
}

export function connectOidcProvider(
	config: OidcConfig,
	connection: OidcProviderConnection,
): OidcProvider {
	const reachingFetch: client.CustomFetch = (url, options) =>
		connection.fetch(url, options).catch((error: unknown) => {
			throw new OidcProviderUnreachableError(error);
		});
	let discovered: Promise<client.Configuration> | undefined;
	const configuration = (): Promise<client.Configuration> => {
		discovered ??= client
			.discovery(
				new URL(config.issuer),
				config.clientId,
				undefined,
				client.ClientSecretBasic(config.clientSecret.reveal()),
				{
					[client.customFetch]: reachingFetch,
					timeout: connection.timeoutMs / 1000,
				},
			)
			.then((discovery) => {
				client.enableNonRepudiationChecks(discovery);
				return discovery;
			})
			.catch((error: unknown) => {
				discovered = undefined;
				throw error;
			});
		return discovered;
	};
	return {
		authorizationRedirect: async (checks) => {
			try {
				const url = client.buildAuthorizationUrl(await configuration(), {
					redirect_uri: config.redirectUrl.href,
					scope: SCOPE,
					state: checks.state,
					nonce: checks.nonce,
					code_challenge: await client.calculatePKCECodeChallenge(
						checks.codeVerifier,
					),
					code_challenge_method: CODE_CHALLENGE_METHOD,
				});
				return { found: true, url };
			} catch (error) {
				return { found: false, reason: providerFailureOf(error) };
			}
		},
		identify: async (callbackParameters, checks) => {
			const callbackUrl = new URL(config.redirectUrl);
			callbackUrl.search = callbackParameters.toString();
			try {
				const tokens = await client.authorizationCodeGrant(
					await configuration(),
					callbackUrl,
					{
						expectedState: checks.state,
						expectedNonce: checks.nonce,
						pkceCodeVerifier: checks.codeVerifier,
						idTokenExpected: true,
					},
				);
				const claims = tokens.claims();
				if (claims === undefined)
					return { identified: false, reason: "invalid_token_response" };
				return {
					identified: true,
					identity: { issuer: config.issuer, subject: claims.sub },
					profile: {
						preferredUsername: textClaim(claims.preferred_username),
						email: textClaim(claims.email),
					},
				};
			} catch (error) {
				return { identified: false, reason: identificationFailureOf(error) };
			}
		},
	};
}
