import type { Journey } from "../drive.ts";

const COMMAND = "Zusammenfassung der Referenz zeigen";

const journey: Journey = {
	title:
		"Run the client command Zusammenfassung der Referenz zeigen from the palette and see the summary view",
	session: "admin",
	async run({ page, state, capture, observe, proves }) {
		const summary = page
			.getByRole("heading", { name: "Referenz-Zusammenfassung" })
			.or(page.getByText("Zusammenfassung, kompakt"));

		await page.goto(state.URL);
		await page.getByRole("button", { name: "Commands" }).waitFor();
		const shownBefore = await summary.count();
		observe(`summary view elements before the command: ${shownBefore}`);
		await capture("before-command");

		await page.getByRole("button", { name: "Commands" }).click();
		await page
			.getByRole("combobox", { name: "Commands suchen" })
			.fill("Zusammenfassung");
		await proves(
			`the palette offers the client command ${COMMAND}`,
			async () => {
				await page
					.getByRole("option", { name: new RegExp(COMMAND) })
					.waitFor({ timeout: 1_000 });
			},
		);
		await capture("command-palette");
		await page.getByRole("option", { name: new RegExp(COMMAND) }).click();

		await proves(
			"the command closes the palette and reports success in the status line",
			async () => {
				await page
					.getByText(`${COMMAND}: erledigt.`)
					.waitFor({ timeout: 1_000 });
				if (await page.getByRole("dialog", { name: "Commands" }).isVisible())
					throw new Error("the palette is still open");
			},
		);
		await proves("the summary view is shown", async () => {
			await summary.first().waitFor({ timeout: 1_000 });
		});
		await proves("no failure is reported", async () => {
			if (await page.getByText(`${COMMAND} ist gescheitert.`).isVisible())
				throw new Error("the status line reports a failed command");
		});
		await capture("summary-shown");

		await page.getByRole("button", { name: "Commands" }).click();
		await page
			.getByRole("combobox", { name: "Commands suchen" })
			.fill("Zusammenfassung");
		await page.getByRole("option", { name: new RegExp(COMMAND) }).click();
		await proves(
			"running it again while the view is open still succeeds",
			async () => {
				await page
					.getByText(`${COMMAND}: erledigt.`)
					.waitFor({ timeout: 1_000 });
				await summary.first().waitFor({ timeout: 1_000 });
			},
		);
		await capture("summary-shown-again");
	},
};

export default journey;
