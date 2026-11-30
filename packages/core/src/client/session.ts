import { z } from "zod";

const SESSION_PATH = "/api/session";

const PLUGIN_LIST_PATH = "/api/plugins";

const CSRF_TOKEN_HEADER = "X-CSRF-Token";

const sessionSchema = z.object({
	user: z.object({ name: z.string() }),
	csrfToken: z.string(),
});

const pluginListSchema = z.object({
	plugins: z.array(z.object({ name: z.string() })),
});

export type Session = {
	readonly user: { readonly name: string };
	readonly csrfToken: string;
};

export type RefusedLogin = "invalid_credentials" | "throttled" | "failed";

export type LoginResult =
	| { readonly loggedIn: true; readonly session: Session }
	| { readonly loggedIn: false; readonly reason: RefusedLogin };

export class UnexpectedResponseError extends Error {
	constructor(path: string, status: number) {
		super(`${path} answered with ${status}`);
		this.name = "UnexpectedResponseError";
	}
}

/** The session of the browser, or `null` if it has none that is valid. */
export async function findSession(): Promise<Session | null> {
	const response = await fetch(SESSION_PATH);
	if (response.status === 401) return null;
	if (!response.ok)
		throw new UnexpectedResponseError(SESSION_PATH, response.status);
	return sessionSchema.parse(await response.json());
}

export async function logIn(
	name: string,
	password: string,
): Promise<LoginResult> {
	const response = await fetch(SESSION_PATH, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ name, password }),
	});
	if (response.ok)
		return {
			loggedIn: true,
			session: sessionSchema.parse(await response.json()),
		};
	switch (response.status) {
		case 400:
		case 401:
			return { loggedIn: false, reason: "invalid_credentials" };
		case 429:
			return { loggedIn: false, reason: "throttled" };
		default:
			return { loggedIn: false, reason: "failed" };
	}
}

export async function logOut(session: Session): Promise<void> {
	const response = await fetch(SESSION_PATH, {
		method: "DELETE",
		headers: { [CSRF_TOKEN_HEADER]: session.csrfToken },
	});
	if (!response.ok && response.status !== 401)
		throw new UnexpectedResponseError(SESSION_PATH, response.status);
}

/** The names of the active plugins, in the order of their activation. */
export async function listActivePlugins(): Promise<readonly string[]> {
	const response = await fetch(PLUGIN_LIST_PATH);
	if (!response.ok)
		throw new UnexpectedResponseError(PLUGIN_LIST_PATH, response.status);
	return pluginListSchema
		.parse(await response.json())
		.plugins.map(({ name }) => name);
}
