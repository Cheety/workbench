import type { Harness, Journey } from "../drive.ts";

const SESSION_COOKIE = "__Host-workbench-session";

async function auditCount(
	query: Harness["query"],
	condition: string,
): Promise<number> {
	const rows = await query(
		`SELECT count(*)::int AS n FROM core.audit_entries WHERE ${condition}`,
	);
	return Number(rows[0]?.n);
}

/** The status of `GET /api/session` sent outside the browser with only the given session cookie. */
async function sessionStatus(url: string, cookie: string): Promise<number> {
	const response = await fetch(new URL("/api/session", url), {
		headers: { cookie: `${SESSION_COOKIE}=${cookie}` },
	});
	return response.status;
}

const UNKNOWN_USER = "login_failure = 'unknown_user'";
const IN_CURRENT_MINUTE =
	"date_trunc('minute', occurred_at, 'UTC') = date_trunc('minute', now(), 'UTC')";

/**
 * The instance folds refused logins of one kind into one audit entry per UTC minute. If this minute already
 * has its unknown_user entry (an earlier viewport), a further refusal adds none, so wait for the next minute:
 * then the attempt of this viewport must add an entry of its own.
 */
async function awaitUnfoldedMinute(
	query: Harness["query"],
	page: Harness["page"],
): Promise<boolean> {
	const [row] = await query(
		`SELECT EXISTS (SELECT 1 FROM core.audit_entries WHERE ${UNKNOWN_USER} AND ${IN_CURRENT_MINUTE}) AS folded,
			extract(epoch FROM date_trunc('minute', now(), 'UTC') + interval '1 minute' - now()) * 1000 AS rest_ms`,
	);
	if (row?.folded !== true) return false;
	await page.waitForTimeout(Number(row.rest_ms) + 500);
	return true;
}

const journey: Journey = {
	title:
		"Sign in with wrong and right credentials, stay signed in across a reload, sign out",
	session: "none",
	async run({
		page,
		context,
		viewport,
		state,
		adminPassword,
		capture,
		observe,
		proves,
		query,
	}) {
		const unknownName = `ghost-${viewport}-${Date.now()}`;
		const loggedInBefore = await auditCount(query, "result = 'logged_in'");

		await page.goto(state.URL);
		await proves("anonymous visitors see the sign-in form", async () => {
			await page
				.getByText("Bei der Workbench anmelden")
				.waitFor({ timeout: 1_000 });
			await page
				.getByRole("button", { name: "Anmelden" })
				.waitFor({ timeout: 1_000 });
		});
		await capture("sign-in-form");

		await page.getByLabel("Name").fill(unknownName);
		await page.getByLabel("Passwort").fill("not-the-password");
		if (await awaitUnfoldedMinute(query, page))
			observe(
				"an earlier refusal already holds this minute's unknown_user audit entry, so the journey waited for the next minute",
			);
		const unknownUserBefore = await auditCount(query, UNKNOWN_USER);
		await page.getByRole("button", { name: "Anmelden" }).click();
		await proves(
			"unknown credentials are refused with a neutral message",
			async () => {
				await page
					.getByText("Name oder Passwort ist falsch.")
					.waitFor({ timeout: 1_000 });
			},
		);
		await capture("credentials-refused");
		await proves("the refused attempt is audited as unknown_user", async () => {
			const count = await auditCount(query, UNKNOWN_USER);
			if (count !== unknownUserBefore + 1)
				throw new Error(`unknown_user rows: ${unknownUserBefore} -> ${count}`);
		});

		await page.getByLabel("Name").fill(state.ADMIN_NAME);
		await page.getByLabel("Passwort").fill(adminPassword);
		await page.getByRole("button", { name: "Anmelden" }).click();
		await proves(
			"valid credentials open the shell for the signed-in user",
			async () => {
				await page
					.getByRole("navigation", { name: "Navigation" })
					.waitFor({ timeout: 1_000 });
				await page
					.getByText(`Angemeldet als ${state.ADMIN_NAME}`)
					.waitFor({ timeout: 1_000 });
			},
		);
		await capture("signed-in-shell");
		await proves("the login is audited as logged_in", async () => {
			const count = await auditCount(query, "result = 'logged_in'");
			if (count !== loggedInBefore + 1)
				throw new Error(`logged_in rows: ${loggedInBefore} -> ${count}`);
		});

		const issued = (await context.cookies()).find(
			(cookie) => cookie.name === SESSION_COOKIE,
		);
		await proves(
			"the session cookie is __Host-, Secure, HttpOnly and SameSite=Strict",
			async () => {
				if (issued === undefined)
					throw new Error(`no ${SESSION_COOKIE} cookie`);
				const flags = {
					secure: issued.secure,
					httpOnly: issued.httpOnly,
					sameSite: issued.sameSite,
					path: issued.path,
				};
				const expected = {
					secure: true,
					httpOnly: true,
					sameSite: "Strict",
					path: "/",
				};
				if (JSON.stringify(flags) !== JSON.stringify(expected))
					throw new Error(JSON.stringify(flags));
			},
		);

		// Without this, the 401 after sign-out would also hold for a cookie the server never accepted outside the browser.
		await proves(
			"the session cookie authenticates a request outside the browser",
			async () => {
				const status = await sessionStatus(state.URL, issued?.value ?? "");
				if (status !== 200) throw new Error(`GET /api/session -> ${status}`);
			},
		);

		await page.reload();
		await proves("a reload keeps the user signed in", async () => {
			await page
				.getByText(`Angemeldet als ${state.ADMIN_NAME}`)
				.waitFor({ timeout: 1_000 });
		});
		await capture("after-reload");

		const signOut = page.getByRole("button", { name: "Abmelden" });
		// Playwright's click scrolls its target into view first, so a passing click alone would not show that the button was reachable without panning.
		await proves(
			'the page has no horizontal overflow and "Abmelden" lies fully in the viewport',
			async () => {
				const fit = await page.evaluate(() => {
					const viewport = document.documentElement.clientWidth;
					const button = [...document.querySelectorAll("button")].find(
						(element) => element.textContent?.trim() === "Abmelden",
					);
					const box = button?.getBoundingClientRect();
					return {
						overflow: document.documentElement.scrollWidth - viewport,
						isInViewport:
							box !== undefined && box.left >= 0 && box.right <= viewport,
					};
				});
				if (fit.overflow !== 0 || !fit.isInViewport)
					throw new Error(JSON.stringify(fit));
			},
		);
		await signOut.click();
		await proves("signing out returns to the sign-in form", async () => {
			await page
				.getByText("Bei der Workbench anmelden")
				.waitFor({ timeout: 1_000 });
		});
		await capture("signed-out");
		await proves("the old session cookie no longer authenticates", async () => {
			const status = await sessionStatus(state.URL, issued?.value ?? "");
			if (status !== 401) throw new Error(`GET /api/session -> ${status}`);
		});
	},
};

export default journey;
