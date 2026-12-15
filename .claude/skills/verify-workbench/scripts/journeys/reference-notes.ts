import type { Harness, Journey } from "../drive.ts";

const NOTE_TABLE = "plugin_workbench__reference.notes";

// The Referenz view lists at most this many notes (`LISTED_NOTES` in packages/plugin-reference/src/client/live-notes.ts).
const LISTED_NOTES = 20;

async function noteRows(query: Harness["query"]): Promise<number> {
	const rows = await query(`SELECT count(*)::int AS n FROM ${NOTE_TABLE}`);
	return Number(rows[0]?.n);
}

const journey: Journey = {
	title:
		"Create notes in the reference plugin by palette and by shortcut, edit one, find them again after a reload",
	session: "admin",
	async run({ page, state, capture, observe, proves, query }) {
		const list = page.getByRole("list", { name: "Notizen dieses Workspace" });
		const notes = list.getByRole("button");
		const rowsBefore = await noteRows(query);

		await page.goto(state.URL);
		await page.getByRole("button", { name: "Referenz öffnen" }).click();
		const compact = page.getByText("Referenz-Plugin, kompakt");
		await proves(
			"the Referenz view renders, as list when wide and as compact placeholder when narrow",
			async () => {
				await list
					.or(page.getByText("Dieser Workspace hat noch keine Notizen."))
					.or(compact)
					.first()
					.waitFor({ timeout: 1_000 });
			},
		);
		await capture("reference-view");
		const isCompact = await compact.isVisible();
		if (isCompact) {
			observe(
				"the view is in its compact form here and lists no notes, so the journey checks creation through the database and the status line only",
			);
		}
		const listedBefore = isCompact ? 0 : await notes.count();
		if (listedBefore + 2 > LISTED_NOTES) {
			observe(
				`the list shows at most ${LISTED_NOTES} notes, so from here on the list count only proves the list stays full; the database rows prove the new notes`,
			);
		}
		const expectListed = async (expected: number): Promise<void> => {
			if (isCompact) return;
			const listed = await notes.count();
			const shown = Math.min(expected, LISTED_NOTES);
			if (listed !== shown)
				throw new Error(`listed notes: expected ${shown}, got ${listed}`);
		};

		await page.getByRole("button", { name: "Commands" }).click();
		await page.getByRole("combobox", { name: "Commands suchen" }).fill("Notiz");
		await capture("command-palette");
		await page.getByRole("option", { name: /Notiz anlegen/ }).click();
		await proves(
			"the command Notiz anlegen adds a note to the list and the database",
			async () => {
				await page
					.getByText("Notiz anlegen: erledigt.")
					.waitFor({ timeout: 1_000 });
				await expectListed(listedBefore + 1);
				const rows = await noteRows(query);
				if (rows !== rowsBefore + 1)
					throw new Error(`note rows: ${rowsBefore} -> ${rows}`);
			},
		);

		await page.keyboard.press("Alt+Shift+N");
		await proves("the shortcut Alt+Shift+N adds a second note", async () => {
			await expectListed(listedBefore + 2);
			const rows = await noteRows(query);
			if (rows !== rowsBefore + 2)
				throw new Error(`note rows: ${rowsBefore} -> ${rows}`);
		});
		await capture("two-notes-added");

		if (isCompact) return;

		// The working copy ("Arbeitsstand der Notiz") stays in the browser; the content is what the instance saves.
		const content = `Tag und veröffentlichen ${state.RUN_ID} ${Date.now()}`;
		const body = page.getByRole("textbox", { name: "Inhalt der Notiz" });
		await notes.first().click();
		await body.fill(content);
		await proves("the edited content is saved in the database", async () => {
			const rows = await query(
				`SELECT count(*)::int AS n FROM ${NOTE_TABLE} WHERE body = '${content}'`,
			);
			if (Number(rows[0]?.n) !== 1)
				throw new Error(`no note row holds the body "${content}"`);
		});
		await capture("note-edited");

		await page.reload();
		await page.getByRole("button", { name: "Referenz öffnen" }).click();
		await proves("the notes survive a reload", async () => {
			await expectListed(listedBefore + 2);
		});
		await notes.first().click();
		await proves("the reopened note shows the edited content", async () => {
			const shown = await body.inputValue({ timeout: 1_000 });
			if (shown !== content) throw new Error(`content is "${shown}"`);
		});
		await capture("after-reload");
	},
};

export default journey;
