import type { Journey } from "../drive.ts";

const SESSION_COOKIE = "__Host-workbench-session";

async function auditCount(
	query: (statement: string) => Promise<readonly Record<string, unknown>[]>,
	condition: string,
): Promise<number> {
	const rows = await query(
		`SELECT count(*)::int AS n FROM core.audit_entries WHERE ${condition}`,
	);
	return Number(rows[0]?.n);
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
		// The instance folds equal failures of one minute into one audit entry, so look at the last two minutes.
		await proves("the refused attempt is audited as unknown_user", async () => {
			const count = await auditCount(
				query,
				"login_failure = 'unknown_user' AND occurred_at > now() - interval '2 minutes'",
			);
			if (count < 1)
				throw new Error("no unknown_user audit entry in the last two minutes");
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

		await page.reload();
		await proves("a reload keeps the user signed in", async () => {
			await page
				.getByText(`Angemeldet als ${state.ADMIN_NAME}`)
				.waitFor({ timeout: 1_000 });
		});
		await capture("after-reload");

		const signOut = page.getByRole("button", { name: "Abmelden" });
		const box = await signOut.boundingBox();
		const viewportWidth = page.viewportSize()?.width ?? 0;
		if (box !== null && box.x + box.width > viewportWidth) {
			observe(
				`"Abmelden" ends at ${Math.round(box.x + box.width)} px but the viewport is ${viewportWidth} px wide: a pointer cannot reach it without panning, so the journey uses focus + Enter`,
			);
			await signOut.focus();
			await page.keyboard.press("Enter");
		} else {
			await signOut.click();
		}
		await proves("signing out returns to the sign-in form", async () => {
			await page
				.getByText("Bei der Workbench anmelden")
				.waitFor({ timeout: 1_000 });
		});
		await capture("signed-out");
		await proves("the old session cookie no longer authenticates", async () => {
			const response = await fetch(new URL("/api/session", state.URL), {
				headers: { cookie: `${SESSION_COOKIE}=${issued?.value ?? ""}` },
			});
			if (response.status !== 401)
				throw new Error(`GET /api/session -> ${response.status}`);
		});
	},
};

export default journey;
