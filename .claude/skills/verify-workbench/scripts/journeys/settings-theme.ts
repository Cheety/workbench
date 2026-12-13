import type { Journey } from "../drive.ts";

const journey: Journey = {
	title:
		"Switch the theme setting to dark in the settings dialog, see it applied, switch it back",
	session: "admin",
	async run({ page, state, capture, proves }) {
		const dialog = page.getByRole("dialog", { name: "Settings" });
		const theme = dialog.getByRole("group", { name: "Theme" });
		const html = page.locator("html");
		const saved = page.getByText("Das Setting ist gespeichert.");

		await page.goto(state.URL);
		await page.getByRole("button", { name: "Settings" }).click();
		await proves("the settings dialog offers the Theme setting", async () => {
			await theme
				.getByRole("combobox", { name: "Dein Wert" })
				.waitFor({ timeout: 1_000 });
		});
		await capture("settings-dialog");

		await theme
			.getByRole("combobox", { name: "Dein Wert" })
			.selectOption({ label: "Dunkel" });
		await theme.getByRole("button", { name: "Deinen Wert speichern" }).click();
		await proves(
			"saving Dunkel marks the page as data-theme=dark",
			async () => {
				await saved.first().waitFor({ timeout: 1_000 });
				const attribute = await html.getAttribute("data-theme");
				if (attribute !== "dark") throw new Error(`data-theme is ${attribute}`);
			},
		);
		await capture("theme-dark");

		await theme
			.getByRole("combobox", { name: "Dein Wert" })
			.selectOption({ label: "Hell" });
		await theme.getByRole("button", { name: "Deinen Wert speichern" }).click();
		await proves("saving Hell takes the dark theme away again", async () => {
			const attribute = await html.getAttribute("data-theme");
			if (attribute === "dark") throw new Error("data-theme is still dark");
		});
		await capture("theme-light");
	},
};

export default journey;
