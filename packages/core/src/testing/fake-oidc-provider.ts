import { z } from "zod";

export const FAKE_OIDC_ISSUER = "https://idp.example/realms/workbench";

export const FAKE_OIDC_CLIENT_ID = "workbench";

export const FAKE_OIDC_CLIENT_SECRET = "s3cr3t-client";

const AUTHORIZATION_ENDPOINT = `${FAKE_OIDC_ISSUER}/authorize`;

const TOKEN_ENDPOINT = `${FAKE_OIDC_ISSUER}/token`;

const JWKS_URI = `${FAKE_OIDC_ISSUER}/jwks`;

const DISCOVERY_URL = `${FAKE_OIDC_ISSUER}/.well-known/openid-configuration`;

const ID_TOKEN_LIFETIME_S = 300;

const PUBLISHED_KEY_ID = "published";

const SIGNING = {
	name: "RSASSA-PKCS1-v1_5",
	modulusLength: 2048,
	publicExponent: new Uint8Array([1, 0, 1]),
	hash: "SHA-256",
} as const;

export type OidcSignIn = {
	readonly subject: string;
	readonly preferredUsername?: string;
	readonly email?: string;
	readonly nonce?: string;
	readonly signingKey?: "published" | "unpublished";
};

export type FakeOidcProvider = {
	readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
	readonly tokenRequests: () => number;
	signIn(authorizationUrl: string, signIn: OidcSignIn): Promise<string>;
	refuse(authorizationUrl: string, error: string): string;
};

export class UnexpectedOidcRequestError extends Error {
	constructor(url: string) {
		super(`the fake OIDC provider has no endpoint ${url}`);
		this.name = "UnexpectedOidcRequestError";
	}
}

type IssuedCode = {
	readonly redirectUri: string;
	readonly codeChallenge: string;
	readonly idToken: string;
};

const authorizationRequest = z.object({
	response_type: z.literal("code"),
	client_id: z.literal(FAKE_OIDC_CLIENT_ID),
	redirect_uri: z.url(),
	scope: z.string().refine((scope) => scope.split(" ").includes("openid")),
	state: z.string().min(1),
	nonce: z.string().min(1),
	code_challenge: z.string().min(1),
	code_challenge_method: z.literal("S256"),
});

const tokenRequest = z.object({
	grant_type: z.literal("authorization_code"),
	code: z.string(),
	redirect_uri: z.string(),
	code_verifier: z.string(),
});

function base64url(bytes: ArrayBuffer | Uint8Array): string {
	return Buffer.from(
		bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes),
	).toString("base64url");
}

function jsonPart(value: unknown): string {
	return base64url(new TextEncoder().encode(JSON.stringify(value)));
}

async function signedJwt(
	key: CryptoKey,
	claims: Record<string, unknown>,
): Promise<string> {
	const input = `${jsonPart({ alg: "RS256", typ: "JWT", kid: PUBLISHED_KEY_ID })}.${jsonPart(claims)}`;
	const signature = await crypto.subtle.sign(
		SIGNING.name,
		key,
		new TextEncoder().encode(input),
	);
	return `${input}.${base64url(signature)}`;
}

async function challengeOf(codeVerifier: string): Promise<string> {
	return base64url(
		await crypto.subtle.digest(
			"SHA-256",
			new TextEncoder().encode(codeVerifier),
		),
	);
}

const BASIC = /^Basic ([A-Za-z0-9+/=]+)$/;

function formDecoded(value: string): string {
	return decodeURIComponent(value.replaceAll("+", " "));
}

function hasClientCredentials(headers: Headers): boolean {
	const credentials = BASIC.exec(headers.get("Authorization") ?? "")?.[1];
	if (credentials === undefined) return false;
	const [id = "", secret = ""] = atob(credentials).split(":");
	return (
		formDecoded(id) === FAKE_OIDC_CLIENT_ID &&
		formDecoded(secret) === FAKE_OIDC_CLIENT_SECRET
	);
}

export async function startFakeOidcProvider(
	now: () => Date,
): Promise<FakeOidcProvider> {
	const published = await crypto.subtle.generateKey(SIGNING, true, [
		"sign",
		"verify",
	]);
	const unpublished = await crypto.subtle.generateKey(SIGNING, true, [
		"sign",
		"verify",
	]);
	const publicJwk = await crypto.subtle.exportKey("jwk", published.publicKey);
	const codes = new Map<string, IssuedCode>();
	let issuedCodes = 0;
	let tokenRequests = 0;

	const redirectTo = (
		authorizationUrl: string,
		parameters: Record<string, string>,
	): {
		readonly request: z.infer<typeof authorizationRequest>;
		readonly location: string;
	} => {
		const url = new URL(authorizationUrl);
		if (`${url.origin}${url.pathname}` !== AUTHORIZATION_ENDPOINT)
			throw new UnexpectedOidcRequestError(authorizationUrl);
		const request = authorizationRequest.parse(
			Object.fromEntries(url.searchParams),
		);
		const location = new URL(request.redirect_uri);
		for (const [name, value] of Object.entries({
			...parameters,
			state: request.state,
		}))
			location.searchParams.set(name, value);
		return { request, location: location.href };
	};

	const tokenResponse = async (init: RequestInit): Promise<Response> => {
		tokenRequests += 1;
		const headers = new Headers(init.headers);
		if (!hasClientCredentials(headers))
			return Response.json({ error: "invalid_client" }, { status: 401 });
		const body = tokenRequest.safeParse(
			Object.fromEntries(new URLSearchParams(String(init.body))),
		);
		if (!body.success)
			return Response.json({ error: "invalid_request" }, { status: 400 });
		const issued = codes.get(body.data.code);
		codes.delete(body.data.code);
		if (
			issued === undefined ||
			issued.redirectUri !== body.data.redirect_uri ||
			issued.codeChallenge !== (await challengeOf(body.data.code_verifier))
		)
			return Response.json({ error: "invalid_grant" }, { status: 400 });
		return Response.json({
			access_token: "fake-access-token",
			token_type: "Bearer",
			expires_in: ID_TOKEN_LIFETIME_S,
			id_token: issued.idToken,
		});
	};

	return {
		fetch: async (url, init) => {
			if (url === DISCOVERY_URL)
				return Response.json({
					issuer: FAKE_OIDC_ISSUER,
					authorization_endpoint: AUTHORIZATION_ENDPOINT,
					token_endpoint: TOKEN_ENDPOINT,
					jwks_uri: JWKS_URI,
					response_types_supported: ["code"],
					subject_types_supported: ["public"],
					id_token_signing_alg_values_supported: ["RS256"],
					code_challenge_methods_supported: ["S256"],
					token_endpoint_auth_methods_supported: ["client_secret_basic"],
				});
			if (url === JWKS_URI)
				return Response.json({
					keys: [
						{ ...publicJwk, kid: PUBLISHED_KEY_ID, use: "sig", alg: "RS256" },
					],
				});
			if (url === TOKEN_ENDPOINT && init.method === "POST")
				return tokenResponse(init);
			throw new UnexpectedOidcRequestError(url);
		},
		tokenRequests: () => tokenRequests,
		signIn: async (authorizationUrl, signIn) => {
			issuedCodes += 1;
			const code = `code-${issuedCodes}`;
			const { request, location } = redirectTo(authorizationUrl, { code });
			const issuedAt = Math.floor(now().getTime() / 1000);
			const idToken = await signedJwt(
				signIn.signingKey === "unpublished"
					? unpublished.privateKey
					: published.privateKey,
				{
					iss: FAKE_OIDC_ISSUER,
					sub: signIn.subject,
					aud: FAKE_OIDC_CLIENT_ID,
					iat: issuedAt,
					exp: issuedAt + ID_TOKEN_LIFETIME_S,
					nonce: signIn.nonce ?? request.nonce,
					...(signIn.preferredUsername === undefined
						? {}
						: { preferred_username: signIn.preferredUsername }),
					...(signIn.email === undefined ? {} : { email: signIn.email }),
				},
			);
			codes.set(code, {
				redirectUri: request.redirect_uri,
				codeChallenge: request.code_challenge,
				idToken,
			});
			return location;
		},
		refuse: (authorizationUrl, error) =>
			redirectTo(authorizationUrl, { error }).location,
	};
}
