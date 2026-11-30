import { z } from "zod";

const SESSION_PATH = "/api/session";

const PLUGIN_LIST_PATH = "/api/plugins";

const CSRF_TOKEN_HEADER = "X-CSRF-Token";

/** The status of the instance for a request without a valid session. */
const UNAUTHENTICATED_STATUS = 401;

const sessionSchema = z.object({
	user: z.object({ name: z.string() }),
	csrfToken: z.string(),
});

const problemSchema = z.object({ code: z.string() });

const pluginListSchema = z.object({
	plugins: z.array(z.object({ name: z.string() })),
});

export type Session = {
	readonly user: { readonly name: string };
	readonly csrfToken: string;
};

export type RefusedLogin =
	| "invalid_input"
	| "invalid_credentials"
	| "throttled"
	| "failed";

/** The refusals the shell tells apart, by the problem code of the instance. */
const REFUSALS_BY_PROBLEM_CODE: ReadonlyMap<string, RefusedLogin> = new Map([
	["invalid_input", "invalid_input"],
	["invalid_credentials", "invalid_credentials"],
	["login_throttled", "throttled"],
]);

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
	if (response.status === UNAUTHENTICATED_STATUS) return null;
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
	const problem = problemSchema.safeParse(await jsonOrUndefined(response));
	return {
		loggedIn: false,
		reason:
			(problem.success
				? REFUSALS_BY_PROBLEM_CODE.get(problem.data.code)
				: undefined) ?? "failed",
	};
}

/** A proxy in front of the instance may answer with a page instead of a problem. */
async function jsonOrUndefined(response: Response): Promise<unknown> {
	try {
		return await response.json();
	} catch (error) {
		if (error instanceof SyntaxError) return undefined;
		throw error;
	}
}

export async function logOut(session: Session): Promise<void> {
	const response = await fetch(SESSION_PATH, {
		method: "DELETE",
		headers: { [CSRF_TOKEN_HEADER]: session.csrfToken },
	});
	if (!response.ok && response.status !== UNAUTHENTICATED_STATUS)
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
