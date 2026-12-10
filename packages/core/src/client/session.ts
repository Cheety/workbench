import type { WorkspaceId } from "@workbench/sdk/client";
import { z } from "zod";
import type { LoginProblemCode } from "../login-problems.ts";
import { pluginClientSchema } from "./client-catalog.ts";
import type { ActivePlugin } from "./client-plugins.ts";
import { MissingChunkError } from "./plugin-chunks.ts";

const SESSION_PATH = "/api/session";

const PLUGIN_LIST_PATH = "/api/plugins";

const CSRF_TOKEN_HEADER = "X-CSRF-Token";

const UNAUTHENTICATED_STATUS = 401;

const sessionSchema = z.object({
	user: z.object({ name: z.string() }),
	isInstanceAdmin: z.boolean(),
	csrfToken: z.string(),
});

const problemSchema = z.object({ code: z.string() });

const pluginListSchema = z.object({
	plugins: z.array(
		z.object({ name: z.string(), client: pluginClientSchema.optional() }),
	),
});

export type Session = z.infer<typeof sessionSchema>;

export type RefusedLogin =
	| "invalid_input"
	| "invalid_credentials"
	| "throttled"
	| "failed";

const REFUSALS: Readonly<Record<LoginProblemCode, RefusedLogin>> = {
	invalid_input: "invalid_input",
	invalid_credentials: "invalid_credentials",
	login_throttled: "throttled",
	too_many_password_checks: "failed",
};

const REFUSALS_BY_PROBLEM_CODE: ReadonlyMap<string, RefusedLogin> = new Map(
	Object.entries(REFUSALS),
);

export type LoginResult =
	| { readonly loggedIn: true; readonly session: Session }
	| { readonly loggedIn: false; readonly reason: RefusedLogin };

export class UnexpectedResponseError extends Error {
	readonly status: number;
	readonly problemCode: string | null;

	constructor(path: string, status: number, problemCode: string | null) {
		super(`${path} answered with ${status}`);
		this.name = "UnexpectedResponseError";
		this.status = status;
		this.problemCode = problemCode;
	}
}

/**
 * A request got no answer: the instance could not be reached, or the connection
 * broke before its answer began. It says nothing about the code that asked.
 */
export class UnreachableInstanceError extends Error {
	constructor(path: string, options: { readonly cause: unknown }) {
		super(`${path} gave no answer`, options);
		this.name = "UnreachableInstanceError";
	}
}

export function reportDefect(
	error: unknown,
	reportError: (error: unknown) => void,
): void {
	if (
		!(error instanceof UnexpectedResponseError) &&
		!(error instanceof UnreachableInstanceError) &&
		!(error instanceof MissingChunkError)
	)
		reportError(error);
}

/**
 * Asks the instance. A request that gets no answer rejects with
 * `UnreachableInstanceError`; any answer, also one outside 2xx, resolves.
 */
export async function requestInstance(
	path: string,
	init: RequestInit,
): Promise<Response> {
	try {
		return await fetch(path, init);
	} catch (error) {
		throw new UnreachableInstanceError(path, { cause: error });
	}
}

export async function findSession(): Promise<Session | null> {
	const response = await requestInstance(SESSION_PATH, { method: "GET" });
	if (response.status === UNAUTHENTICATED_STATUS) return null;
	if (!response.ok)
		throw new UnexpectedResponseError(SESSION_PATH, response.status, null);
	return sessionSchema.parse(await response.json());
}

export async function logIn(
	name: string,
	password: string,
): Promise<LoginResult> {
	const response = await requestInstance(SESSION_PATH, {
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

async function problemCodeOf(response: Response): Promise<string | null> {
	const problem = problemSchema.safeParse(await jsonOrUndefined(response));
	return problem.success ? problem.data.code : null;
}

async function jsonOrUndefined(response: Response): Promise<unknown> {
	try {
		return await response.json();
	} catch (error) {
		if (error instanceof SyntaxError) return undefined;
		throw error;
	}
}

export async function logOut(session: Session): Promise<void> {
	const response = await requestInstance(SESSION_PATH, {
		method: "DELETE",
		headers: { [CSRF_TOKEN_HEADER]: session.csrfToken },
	});
	if (!response.ok && response.status !== UNAUTHENTICATED_STATUS)
		throw new UnexpectedResponseError(SESSION_PATH, response.status, null);
}

export function instanceOperationPath(operation: string): string {
	return `/api/operations/${operation}`;
}

export function workspaceOperationPath(
	workspace: WorkspaceId,
	operation: string,
): string {
	return `/api/workspaces/${encodeURIComponent(workspace)}/operations/${operation}`;
}

/**
 * Calls an operation of the HTTP API in the session, with its CSRF token, and
 * returns the answer as unchecked JSON. Throws `UnexpectedResponseError` for
 * any answer but 2xx.
 */
export async function callOperation(
	session: Session,
	path: string,
	input: unknown,
): Promise<unknown> {
	const response = await requestInstance(path, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			[CSRF_TOKEN_HEADER]: session.csrfToken,
		},
		body: JSON.stringify(input),
	});
	if (!response.ok)
		throw new UnexpectedResponseError(
			path,
			response.status,
			await problemCodeOf(response),
		);
	return response.json();
}

export async function listActivePlugins(): Promise<readonly ActivePlugin[]> {
	const response = await requestInstance(PLUGIN_LIST_PATH, { method: "GET" });
	if (!response.ok)
		throw new UnexpectedResponseError(PLUGIN_LIST_PATH, response.status, null);
	return pluginListSchema
		.parse(await response.json())
		.plugins.map(({ name, client }) => ({ name, client: client ?? null }));
}
