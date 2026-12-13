import type { Harness, Journey } from "../drive.ts";

type StoredTheme = { readonly value: unknown; readonly setAt: number };

/** The admin's own value of `core.theme` as the instance stored it, or null if the admin has none. */
async function storedTheme(
	query: Harness["query"],
	adminId: string,
): Promise<StoredTheme | null> {
	const [row] = await query(
		`SELECT value, set_at FROM core.user_setting_values
		WHERE actor_kind = 'user' AND actor_id = '${adminId}' AND setting = 'core.theme'`,
	);
	if (row === undefined) return null;
	return { value: row.value, setAt: new Date(String(row.set_at)).getTime() };
}

/** Throws unless the stored value is `expected` and was stored after `before`, so an older row cannot count. */
async function expectStored(
	query: Harness["query"],
	adminId: string,
	expected: string,
	before: StoredTheme | null,
): Promise<void> {
	const stored = await storedTheme(query, adminId);
	if (stored?.value !== expected || stored.setAt <= (before?.setAt ?? 0))
		throw new Error(
			`stored theme: ${JSON.stringify(before)} -> ${JSON.stringify(stored)}`,
		);
}

const journey: Journey = {
	title:
		"Switch the theme setting to dark in the settings dialog, see it applied and kept across a reload, switch it back",
	session: "admin",
	async run({ page, state, capture, proves, query }) {
		const dialog = page.getByRole("dialog", { name: "Settings" });
		const theme = dialog.getByRole("group", { name: "Theme" });
		const value = theme.getByRole("combobox", { name: "Dein Wert" });
		const html = page.locator("html");
		const saved = dialog.getByText("Das Setting ist gespeichert.");
		const openSettings = () =>
			page.getByRole("button", { name: "Settings" }).click();

		await page.goto(state.URL);
		await openSettings();
		await proves("the settings dialog offers the Theme setting", async () => {
			await value.waitFor({ timeout: 1_000 });
		});
		await capture("settings-dialog");

		const beforeDark = await storedTheme(query, state.ADMIN_ID);
		await value.selectOption({ label: "Dunkel" });
		await theme.getByRole("button", { name: "Deinen Wert speichern" }).click();
		await proves(
			"saving Dunkel stores dark and marks the page as data-theme=dark",
			async () => {
				await saved.waitFor({ timeout: 1_000 });
				await expectStored(query, state.ADMIN_ID, "dark", beforeDark);
				const attribute = await html.getAttribute("data-theme");
				if (attribute !== "dark") throw new Error(`data-theme is ${attribute}`);
			},
		);
		await capture("theme-dark");

		// The browser keeps the last theme as a hint for the next load; without it only the instance can name dark.
		await page.evaluate(() => window.localStorage.clear());
		await page.reload();
		await proves("dark is still applied after a reload", async () => {
			await page
				.getByRole("navigation", { name: "Navigation" })
				.waitFor({ timeout: 1_000 });
			const attribute = await html.getAttribute("data-theme");
			if (attribute !== "dark") throw new Error(`data-theme is ${attribute}`);
		});
		await capture("theme-dark-after-reload");

		await openSettings();
		const beforeLight = await storedTheme(query, state.ADMIN_ID);
		await value.selectOption({ label: "Hell" });
		await theme.getByRole("button", { name: "Deinen Wert speichern" }).click();
		await proves(
			"saving Hell stores light and takes the dark theme away again",
			async () => {
				await saved.waitFor({ timeout: 1_000 });
				await expectStored(query, state.ADMIN_ID, "light", beforeLight);
				const attribute = await html.getAttribute("data-theme");
				if (attribute === "dark") throw new Error("data-theme is still dark");
			},
		);
		await capture("theme-light");
	},
};

export default journey;
