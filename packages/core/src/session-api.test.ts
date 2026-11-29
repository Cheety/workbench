import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { type ApiInstance, startApiInstance } from "./testing/api-instance.ts";

const PASSWORD = "correct horse battery staple";

const SESSION_PATH = "/api/session";

const SESSION_COOKIE = "__Host-workbench-session";

const instances: ApiInstance[] = [];

afterEach(async () => {
	for (const instance of instances.splice(0)) await instance.stop();
});

async function startInstance(): Promise<ApiInstance> {
	const instance = await startApiInstance([]);
	instances.push(instance);
	return instance;
}

const loggedIn = z.object({ csrfToken: z.string() });

type Session = {
	readonly cookie: string;
	readonly csrfToken: string;
};

async function expiredSession(api: ApiInstance): Promise<Session> {
	await api.createUser("alice", PASSWORD);
	const response = await api.post(
		SESSION_PATH,
		JSON.stringify({ name: "alice", password: PASSWORD }),
		{ "Content-Type": "application/json" },
	);
	const cookie = Bun.Cookie.parse(response.headers.get("Set-Cookie") ?? "");
	const { csrfToken } = loggedIn.parse(await response.json());
	api.setClock(new Date("2026-11-26T20:00:00.000Z"));
	return { cookie: `${cookie.name}=${cookie.value}`, csrfToken };
}

function unknownSession(): Promise<Session> {
	return Promise.resolve({
		cookie: `${SESSION_COOKIE}=wbs_never-issued`,
		csrfToken: "never-issued",
	});
}

const REQUESTS = [
	{ case: "reading the session", method: "GET", path: SESSION_PATH },
	{ case: "logging out", method: "DELETE", path: SESSION_PATH },
	{
		case: "calling an operation",
		method: "POST",
		path: "/api/operations/core.listWorkspaces",
	},
	{ case: "listing the operations", method: "GET", path: "/api/operations" },
];

const SESSIONS = [
	{ session: "an expired session", open: expiredSession },
	{ session: "an unknown session", open: unknownSession },
];

describe("a request with the cookie of a session that no longer authenticates", () => {
	test.each(
		REQUESTS.flatMap((request) =>
			SESSIONS.map((session) => ({ ...request, ...session })),
		),
	)(
		"is answered with 401 and a Set-Cookie that removes the cookie when $case with $session",
		async ({ method, path, open }) => {
			const api = await startInstance();
			const session = await open(api);

			const response = await fetch(`${api.url}${path}`, {
				method,
				headers: { Cookie: session.cookie, "X-CSRF-Token": session.csrfToken },
				body:
					method === "POST"
						? JSON.stringify({ limit: 10, cursor: null })
						: undefined,
			});

			expect(response.status).toBe(401);
			expect(response.headers.has("Set-Cookie")).toBe(true);
			const cleared = Bun.Cookie.parse(
				response.headers.get("Set-Cookie") ?? "",
			);
			expect({
				name: cleared.name,
				value: cleared.value,
				maxAge: cleared.maxAge,
				path: cleared.path,
				secure: cleared.secure,
				httpOnly: cleared.httpOnly,
				sameSite: cleared.sameSite,
			}).toEqual({
				name: SESSION_COOKIE,
				value: "",
				maxAge: 0,
				path: "/",
				secure: true,
				httpOnly: true,
				sameSite: "strict",
			});
		},
	);
});

describe("the answer to a request without a valid session", () => {
	test.each([
		{ case: "without a cookie", path: SESSION_PATH, headers: {} },
		{
			case: "with the cookie of an unknown session",
			path: SESSION_PATH,
			headers: { Cookie: `${SESSION_COOKIE}=wbs_never-issued` },
		},
		{
			case: "with the cookie of an unknown session on the list of operations",
			path: "/api/operations",
			headers: { Cookie: `${SESSION_COOKIE}=wbs_never-issued` },
		},
	])(
		"names the session cookie instead of an API token as what the request needs $case",
		async ({ path, headers }) => {
			const api = await startInstance();

			const response = await fetch(`${api.url}${path}`, { headers });

			expect(response.status).toBe(401);
			expect(await response.json()).toMatchObject({
				code: "unauthenticated",
				detail: "the request needs a valid session cookie",
			});
		},
	);
});
