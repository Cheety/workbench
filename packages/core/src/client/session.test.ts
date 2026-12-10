import { afterEach, describe, expect, test } from "bun:test";
import { workspaceId } from "@workbench/sdk/client";
import { listExecutableOperations } from "./commands-api.ts";
import {
	callOperation,
	findSession,
	listActivePlugins,
	logIn,
	logOut,
	reportDefect,
	type Session,
} from "./session.ts";

const SESSION: Session = {
	user: { name: "ada" },
	isInstanceAdmin: false,
	csrfToken: "csrf-token",
};

const REQUESTS: readonly (readonly [string, () => Promise<unknown>])[] = [
	["finding the session", () => findSession()],
	["logging in", () => logIn("ada", "a password")],
	["logging out", () => logOut(SESSION)],
	[
		"calling an operation",
		() => callOperation(SESSION, "/api/operations/core.listSources", {}),
	],
	["listing the active plugins", () => listActivePlugins()],
	[
		"listing the executable operations",
		() =>
			listExecutableOperations(
				workspaceId("00000000-0000-4000-8000-000000000001"),
			),
	],
];

async function defectsOf(request: () => Promise<unknown>): Promise<unknown[]> {
	const reported: unknown[] = [];
	await request().catch((error: unknown) =>
		reportDefect(error, (defect) => reported.push(defect)),
	);
	return reported;
}

describe("reportDefect", () => {
	const realFetch = globalThis.fetch;

	function answerRequestsWith(answer: () => Promise<Response>): void {
		globalThis.fetch = Object.assign(answer, {
			preconnect: realFetch.preconnect,
		});
	}

	afterEach(() => {
		globalThis.fetch = realFetch;
	});

	test.each(REQUESTS)(
		"reports no defect when %s reaches no instance",
		async (_name, request) => {
			answerRequestsWith(() =>
				Promise.reject(new TypeError("Failed to fetch")),
			);

			const reported = await defectsOf(request);

			expect(reported).toEqual([]);
		},
	);

	test("reports an answer of the instance that is no JSON", async () => {
		answerRequestsWith(async () => new Response("<html>", { status: 200 }));

		const reported = await defectsOf(() =>
			callOperation(SESSION, "/api/operations/core.listSources", {}),
		);

		expect(reported).toEqual([expect.any(SyntaxError)]);
	});
});
