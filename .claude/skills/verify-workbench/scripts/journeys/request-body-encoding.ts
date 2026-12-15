/**
 * A request body that is not UTF-8 is unreadable input (README "HTTP-API", `invalid_input`): the operation
 * endpoint, the login and the invitation redemption answer 400 `invalid_input` and run nothing; a body over
 * 1 MiB still gets 413 first; UTF-8 with multi-byte characters round-trips unchanged.
 *
 * A browser always encodes as UTF-8, so the shell cannot send such a body: the journey plays an HTTP client.
 * The operation and the invitation calls run in the signed-in admin session with its CSRF token, the login
 * and the redemptions without a session. Every body is sent as raw bytes; an object in `data` would be
 * re-encoded as valid UTF-8 and prove nothing. The Referenz view shows the result. The invitation token is
 * never logged or captured.
 */
import { readFileSync, statSync } from "node:fs";
import type { Harness, Journey } from "../drive.ts";

const NOTE_TABLE = "plugin_workbench__reference.notes";
const CREATE_NOTE = "workbench/reference.createNote";
const CREATE_INVITATION = "core.createInvitation";
const MAX_BODY_BYTES = 1_048_576;
const LATIN1_U_UMLAUT = 0xfc;
const JSON_HEADERS = { "Content-Type": "application/json" };

/** `prefix` + the Latin-1 byte of "ü" + `suffix`: valid JSON, but no UTF-8. */
function latin1Body(prefix: string, suffix: string): Buffer {
	return Buffer.concat([
		Buffer.from(prefix, "utf8"),
		Buffer.from([LATIN1_U_UMLAUT]),
		Buffer.from(suffix, "utf8"),
	]);
}

type Answer = {
	readonly status: number;
	readonly body: Record<string, unknown>;
	readonly setCookie: string | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function answerOf(response: Response): Promise<Answer> {
	const text = await response.text();
	const parsed: unknown = text === "" ? {} : JSON.parse(text);
	if (!isRecord(parsed))
		throw new Error(`${response.status}: the body is no JSON object`);
	return {
		status: response.status,
		body: parsed,
		setCookie: response.headers.get("set-cookie"),
	};
}

function expectProblem(answer: Answer, status: number, code: string): void {
	if (answer.status !== status || answer.body.code !== code)
		throw new Error(
			`expected ${status} ${code}, got ${answer.status} ${JSON.stringify(answer.body)}`,
		);
}

function expectEqual(label: string, actual: unknown, expected: unknown): void {
	if (JSON.stringify(actual) !== JSON.stringify(expected))
		throw new Error(
			`${label}: ${JSON.stringify(actual)} (expected ${JSON.stringify(expected)})`,
		);
}

async function count(
	query: Harness["query"],
	statement: string,
): Promise<number> {
	const rows = await query(statement);
	return Number(rows[0]?.n);
}

/** The server log written after `offset`, the byte length it had before. */
function logSince(path: string, offset: number): string {
	return readFileSync(path).subarray(offset).toString("utf8");
}

/** The admin session's cookie header and CSRF token, for calls outside the browser. */
async function adminSession(
	h: Harness,
): Promise<{ cookie: string; csrfToken: string }> {
	const cookies = await h.context.cookies(h.state.URL);
	const cookie = cookies
		.map(({ name, value }) => `${name}=${value}`)
		.join("; ");
	const response = await fetch(new URL("/api/session", h.state.URL), {
		headers: { cookie },
	});
	const body: unknown = await response.json();
	if (!isRecord(body) || typeof body.csrfToken !== "string")
		throw new Error(`GET /api/session: ${response.status}, no csrfToken`);
	return { cookie, csrfToken: body.csrfToken };
}

const journey: Journey = {
	title:
		"Bodies that are not UTF-8 are refused with 400 invalid_input by an operation, the login and the invitation redemption; UTF-8 round-trips",
	session: "admin",
	async run(h) {
		const { page, viewport, state, capture, observe, proves, query } = h;
		const stamp = `${viewport}-${Date.now()}`;
		const notesOfWorkspace = `SELECT count(*)::int AS n FROM ${NOTE_TABLE} WHERE workspace_id = '${state.WORKSPACE_ID}'`;
		const auditRows = "SELECT count(*)::int AS n FROM core.audit_entries";
		const session = await adminSession(h);
		const sessionHeaders = {
			...JSON_HEADERS,
			cookie: session.cookie,
			"X-CSRF-Token": session.csrfToken,
		};
		const operationUrl = new URL(
			`/api/workspaces/${state.WORKSPACE_ID}/operations/${CREATE_NOTE}`,
			state.URL,
		);

		await page.goto(state.URL);
		await page.getByRole("button", { name: "Referenz öffnen" }).click();
		await capture("referenz-before");

		// Operation endpoint: no note, no audit entry.
		const notesBefore = await count(query, notesOfWorkspace);
		const auditBefore = await count(query, auditRows);
		const refusedOperation = await answerOf(
			await fetch(operationUrl, {
				method: "POST",
				headers: sessionHeaders,
				body: latin1Body('{"title":"M', `ller ${stamp}"}`),
			}),
		);
		await proves(
			"createNote with a Latin-1 body answers 400 invalid_input, detail 'the request body is not UTF-8 JSON'",
			async () => {
				expectProblem(refusedOperation, 400, "invalid_input");
				expectEqual(
					"detail",
					refusedOperation.body.detail,
					"the request body is not UTF-8 JSON",
				);
			},
		);
		await proves(
			"the refused createNote added no note row and no audit entry",
			async () => {
				expectEqual("notes", await count(query, notesOfWorkspace), notesBefore);
				expectEqual("audit rows", await count(query, auditRows), auditBefore);
			},
		);

		// Size first: a body over 1 MiB that is also no UTF-8 gets 413.
		const oversized = latin1Body(
			'{"title":"M',
			`ller","pad":"${"x".repeat(MAX_BODY_BYTES)}"}`,
		);
		const tooLarge = await answerOf(
			await fetch(operationUrl, {
				method: "POST",
				headers: sessionHeaders,
				body: oversized,
			}),
		);
		await proves(
			"a body over 1 MiB with a Latin-1 byte answers 413 body_too_large, not 400",
			async () => expectProblem(tooLarge, 413, "body_too_large"),
		);

		// UTF-8 round-trip, shown in the Referenz view.
		const title = `Jürgen 🦊 ${stamp}`;
		const created = await answerOf(
			await fetch(operationUrl, {
				method: "POST",
				headers: sessionHeaders,
				body: Buffer.from(JSON.stringify({ title }), "utf8"),
			}),
		);
		await proves(
			"createNote with a UTF-8 title 'Jürgen 🦊 …' answers 200 and stores the title unchanged",
			async () => {
				expectEqual("status", created.status, 200);
				expectEqual("answered title", created.body.title, title);
				const [row] = await query(
					`SELECT title FROM ${NOTE_TABLE} WHERE id = '${String(created.body.id)}'`,
				);
				expectEqual("stored title", row?.title, title);
				expectEqual(
					"notes",
					await count(query, notesOfWorkspace),
					notesBefore + 1,
				);
			},
		);
		await page.reload();
		await page.getByRole("button", { name: "Referenz öffnen" }).click();
		const compact = page.getByText("Referenz-Plugin, kompakt");
		const list = page.getByRole("list", { name: "Notizen dieses Workspace" });
		await proves(
			"the Referenz view lists the UTF-8 note by its exact title and no note with U+FFFD (compact view: list not shown)",
			async () => {
				await list.or(compact).first().waitFor({ timeout: 1_000 });
				if (await compact.isVisible()) return;
				await list
					.getByRole("button", { name: title, exact: true })
					.waitFor({ timeout: 1_000 });
				const replaced = await list.getByRole("button", { name: /�/ }).count();
				expectEqual("notes with U+FFFD", replaced, 0);
			},
		);
		if (await compact.isVisible())
			observe(
				`${viewport}: the Referenz view is compact, the list is not shown; the round-trip is proven by the API answer and the row`,
			);
		await capture("referenz-after-utf8-note");

		// Login: no credential check, no cookie, no attempt counted.
		const logOffset = statSync(state.SERVER_LOG).size;
		const throttlesBefore = await count(
			query,
			"SELECT count(*)::int AS n FROM core.login_throttles",
		);
		const failedLoginsBefore = await count(
			query,
			"SELECT count(*)::int AS n FROM core.audit_entries WHERE result = 'login_failed'",
		);
		const refusedLogin = await answerOf(
			await fetch(new URL("/api/session", state.URL), {
				method: "POST",
				headers: JSON_HEADERS,
				body: latin1Body(
					'{"name":"m',
					`ller-${stamp}","password":"not-checked-${stamp}"}`,
				),
			}),
		);
		await proves(
			"POST /api/session with a Latin-1 body answers 400 invalid_input without Set-Cookie",
			async () => {
				expectProblem(refusedLogin, 400, "invalid_input");
				expectEqual("Set-Cookie", refusedLogin.setCookie, null);
			},
		);
		await proves(
			"the refused login checked no credentials: no 'login failed' or 'user logged in' log line, no login_failed audit row, no throttle row",
			async () => {
				const log = logSince(state.SERVER_LOG, logOffset);
				if (
					log.includes('"message":"login failed"') ||
					log.includes('"message":"user logged in"')
				)
					throw new Error("the log has a login entry after the refused login");
				expectEqual(
					"login_failed audit rows",
					await count(
						query,
						"SELECT count(*)::int AS n FROM core.audit_entries WHERE result = 'login_failed'",
					),
					failedLoginsBefore,
				);
				expectEqual(
					"login_throttles rows",
					await count(
						query,
						"SELECT count(*)::int AS n FROM core.login_throttles",
					),
					throttlesBefore,
				);
			},
		);

		// Invitation: refused redemption leaves it redeemable, creates no user.
		const invitation = await answerOf(
			await fetch(new URL(`/api/operations/${CREATE_INVITATION}`, state.URL), {
				method: "POST",
				headers: sessionHeaders,
				body: JSON.stringify({
					workspace: state.WORKSPACE_ID,
					role: "viewer",
					validDays: 1,
				}),
			}),
		);
		if (invitation.status !== 200 || typeof invitation.body.token !== "string")
			throw new Error(`${CREATE_INVITATION}: ${invitation.status}`);
		const token = invitation.body.token;
		const invitationId = String(invitation.body.id);
		const invitationState = `SELECT redeemed_at, redemption_attempts, user_id FROM core.invitations WHERE id = '${invitationId}'`;
		const usersBefore = await count(
			query,
			"SELECT count(*)::int AS n FROM core.users",
		);
		const password = `verify-redeem-${stamp}`;
		const redeemUrl = new URL("/api/session/invitation", state.URL);
		const refusedRedemption = await answerOf(
			await fetch(redeemUrl, {
				method: "POST",
				headers: JSON_HEADERS,
				body: latin1Body(
					`{"token":"${token}","name":"j`,
					`rgen-${stamp}","password":"${password}"}`,
				),
			}),
		);
		await proves(
			"POST /api/session/invitation with a Latin-1 body answers 400 invalid_input without Set-Cookie",
			async () => {
				expectProblem(refusedRedemption, 400, "invalid_input");
				expectEqual("Set-Cookie", refusedRedemption.setCookie, null);
			},
		);
		await proves(
			"the refused redemption left the invitation unredeemed with no attempt counted and created no user",
			async () => {
				const [row] = await query(invitationState);
				expectEqual("redeemed_at", row?.redeemed_at, null);
				expectEqual("redemption_attempts", row?.redemption_attempts, 0);
				expectEqual(
					"users",
					await count(query, "SELECT count(*)::int AS n FROM core.users"),
					usersBefore,
				);
			},
		);

		const name = `jürgen-${stamp}`;
		const redeemed = await answerOf(
			await fetch(redeemUrl, {
				method: "POST",
				headers: JSON_HEADERS,
				body: Buffer.from(JSON.stringify({ token, name, password }), "utf8"),
			}),
		);
		await proves(
			"the same invitation is then redeemed with a UTF-8 name 'jürgen-…': 200, session cookie, the user row has the name unchanged",
			async () => {
				expectEqual("status", redeemed.status, 200);
				if (!redeemed.setCookie?.startsWith("__Host-workbench-session="))
					throw new Error("no session cookie");
				const [row] = await query(invitationState);
				if (row?.redeemed_at === null) throw new Error("not redeemed");
				const [user] = await query(
					`SELECT name FROM core.users WHERE id = '${String(row?.user_id)}'`,
				);
				expectEqual("user name", user?.name, name);
			},
		);
		await capture("referenz-after-requests");
	},
};

export default journey;
