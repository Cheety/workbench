import type { Harness, Journey } from "../drive.ts";

const COMMAND = "Notiz anlegen";
const COMMAND_ID = "workbench/reference.createNote";
const OTHER_COMMAND = "Zusammenfassung der Referenz zeigen";
const OWN_KEYS = "Alt+Shift+M";

async function ownShortcut({
	query,
	state,
}: Harness): Promise<string | null | undefined> {
	const [row] = await query(
		`SELECT shortcut FROM core.shortcuts
		WHERE actor_kind = 'user' AND actor_id = '${state.ADMIN_ID}' AND command = '${COMMAND_ID}'`,
	);
	if (row === undefined) return undefined;
	return typeof row.shortcut === "string" ? row.shortcut : null;
}

async function noteRows({ query }: Harness): Promise<number> {
	const [row] = await query(
		"SELECT count(*)::int AS n FROM plugin_workbench__reference.notes",
	);
	return Number(row?.n ?? 0);
}

/**
 * A run that failed between saving the own key and restoring the default
 * leaves the own key in `core.shortcuts`; it would replace Alt+Shift+N for
 * this journey and for `reference-notes`. Undo it the way a user does.
 */
async function restoreDefaultLeftBehind(h: Harness): Promise<void> {
	const leftover = await ownShortcut(h);
	if (leftover === undefined) return;
	h.observe(
		`${COMMAND} had the own shortcut ${String(leftover)} left behind; restored the default first`,
	);
	const shortcuts = h.page.getByRole("dialog", { name: "Tastenkürzel" });
	await h.page
		.getByRole("button", { name: "Tastenkürzel", exact: true })
		.click();
	await shortcuts
		.getByRole("button", { name: `Default-Kürzel von ${COMMAND} verwenden` })
		.click();
	await shortcuts
		.getByText("Das Tastenkürzel ist gespeichert.")
		.waitFor({ timeout: 5_000 });
	await shortcuts.getByRole("button", { name: "Schließen" }).click();
	const stored = await ownShortcut(h);
	if (stored !== undefined)
		throw new Error(
			`core.shortcuts still holds ${String(stored)} for ${COMMAND}`,
		);
	await h.page.getByText(`Angemeldet als ${h.state.ADMIN_NAME}`).click();
}

const journey: Journey = {
	title:
		"Open the palette with Ctrl+K, give Notiz anlegen an own shortcut in the Tastenkürzel dialog, see taken and reserved keys refused, run it by the new key, restore the default",
	session: "admin",
	async run(h) {
		const { page, state, capture, proves } = h;
		const shortcuts = page.getByRole("dialog", { name: "Tastenkürzel" });
		const status = shortcuts.getByText("Das Tastenkürzel ist gespeichert.");

		await page.goto(state.URL);
		await page.getByText(`Angemeldet als ${state.ADMIN_NAME}`).click();
		await restoreDefaultLeftBehind(h);
		await page.keyboard.press("Control+K");
		await proves("Ctrl+K opens the palette", async () => {
			await page
				.getByRole("combobox", { name: "Commands suchen" })
				.waitFor({ timeout: 1_000 });
		});
		await capture("palette-by-ctrl-k");
		await page
			.getByRole("dialog", { name: "Commands" })
			.getByRole("button", { name: "Schließen" })
			.click();

		await page
			.getByRole("button", { name: "Tastenkürzel", exact: true })
			.click();
		await proves(
			`the dialog lists ${COMMAND} with its default Alt+Shift+N`,
			async () => {
				await shortcuts.getByText(COMMAND, { exact: true }).waitFor({
					timeout: 1_000,
				});
				await shortcuts
					.getByText("Alt+Shift+N", { exact: true })
					.waitFor({ timeout: 1_000 });
			},
		);
		await capture("shortcuts-dialog");

		await shortcuts
			.getByRole("button", { name: `Tastenkürzel von ${COMMAND} ändern` })
			.click();
		await page.keyboard.press(OWN_KEYS);
		await proves(
			`recording ${OWN_KEYS} saves it as the own shortcut in core.shortcuts`,
			async () => {
				await status.waitFor({ timeout: 1_000 });
				await shortcuts
					.getByText(`${OWN_KEYS}, dein eigenes`)
					.waitFor({ timeout: 1_000 });
				const stored = await ownShortcut(h);
				if (stored !== OWN_KEYS)
					throw new Error(`core.shortcuts holds ${String(stored)}`);
			},
		);
		await capture("own-shortcut-saved");

		await shortcuts
			.getByRole("button", { name: `Tastenkürzel von ${OTHER_COMMAND} ändern` })
			.click();
		await page.keyboard.press(OWN_KEYS);
		await proves("a key another command holds is refused", async () => {
			await shortcuts
				.getByText(`${OWN_KEYS} ist schon das Tastenkürzel von ${COMMAND}.`)
				.waitFor({ timeout: 1_000 });
		});
		await page.keyboard.press("Control+K");
		await proves("Ctrl+K is refused as reserved for the palette", async () => {
			await shortcuts
				.getByText("Ctrl+K öffnet die Commands und lässt sich nicht wählen.")
				.waitFor({ timeout: 1_000 });
		});
		await capture("keys-refused");
		await shortcuts.getByRole("button", { name: "Schließen" }).click();

		const rowsBefore = await noteRows(h);
		await page.getByText(`Angemeldet als ${state.ADMIN_NAME}`).click();
		await page.keyboard.press(OWN_KEYS);
		await proves(`${OWN_KEYS} now runs ${COMMAND}`, async () => {
			await page.getByText(`${COMMAND}: erledigt.`).waitFor({ timeout: 1_000 });
			const rows = await noteRows(h);
			if (rows !== rowsBefore + 1)
				throw new Error(`note rows: ${rowsBefore} -> ${rows}`);
		});
		await capture("run-by-own-shortcut");

		await page
			.getByRole("button", { name: "Tastenkürzel", exact: true })
			.click();
		await shortcuts
			.getByRole("button", { name: `Default-Kürzel von ${COMMAND} verwenden` })
			.click();
		await proves(
			"using the default again removes the own shortcut",
			async () => {
				await status.waitFor({ timeout: 1_000 });
				await shortcuts
					.getByText("Alt+Shift+N", { exact: true })
					.waitFor({ timeout: 1_000 });
				const stored = await ownShortcut(h);
				if (stored !== undefined)
					throw new Error(`core.shortcuts still holds ${String(stored)}`);
			},
		);
		await capture("default-restored");
		await shortcuts.getByRole("button", { name: "Schließen" }).click();
	},
};

export default journey;
