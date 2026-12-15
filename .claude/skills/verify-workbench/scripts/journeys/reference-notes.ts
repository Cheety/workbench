import type { Harness, Journey, Locator } from "../drive.ts";

const NOTE_TABLE = "plugin_workbench__reference.notes";

// The Referenz view lists at most this many notes (`LISTED_NOTES` in packages/plugin-reference/src/client/live-notes.ts).
const LISTED_NOTES = 20;

type Row = Awaited<ReturnType<Locator["elementHandle"]>>;

// Only at tablet is the main region narrow enough for the compact form (see features/reference-notes.md).
const COMPACT_VIEWPORT: Harness["viewport"] = "tablet";

async function noteRows(
	query: Harness["query"],
	workspaceId: string,
): Promise<number> {
	const rows = await query(
		`SELECT count(*)::int AS n FROM ${NOTE_TABLE} WHERE workspace_id = '${workspaceId}'`,
	);
	return Number(rows[0]?.n);
}

// The same order as `listNotes` under the default `noteOrder` "newestFirst".
async function newestNoteId(
	query: Harness["query"],
	workspaceId: string,
): Promise<string> {
	const rows = await query(
		`SELECT id FROM ${NOTE_TABLE} WHERE workspace_id = '${workspaceId}' ORDER BY created_at DESC, id DESC LIMIT 1`,
	);
	return String(rows[0]?.id);
}

const journey: Journey = {
	title:
		"Create notes in the reference plugin by palette and by shortcut, edit one, find them again after a reload",
	session: "admin",
	async run({ page, viewport, state, capture, observe, proves, query }) {
		const list = page.getByRole("list", { name: "Notizen dieses Workspace" });
		const notes = list.getByRole("button");
		const rowsBefore = await noteRows(query, state.WORKSPACE_ID);

		await page.goto(state.URL);
		await page.getByRole("button", { name: "Referenz öffnen" }).click();
		const compact = page.getByText("Referenz-Plugin, kompakt");
		const empty = page.getByText("Dieser Workspace hat noch keine Notizen.");
		await proves(
			`the Referenz view renders the list, or its empty message while the workspace has no notes; compact only at ${COMPACT_VIEWPORT}`,
			async () => {
				await list.or(empty).or(compact).first().waitFor({ timeout: 1_000 });
				if (await compact.isVisible()) {
					if (viewport !== COMPACT_VIEWPORT)
						throw new Error(
							`the view is compact at ${viewport}, where it must list the notes`,
						);
					return;
				}
				const shown = rowsBefore === 0 ? empty : list;
				if (!(await shown.isVisible()))
					throw new Error(
						rowsBefore === 0
							? "the workspace has no notes, but the empty message is not shown"
							: `the workspace has ${rowsBefore} notes, but their list is not shown`,
					);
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
				`the list shows at most ${LISTED_NOTES} notes, so its count stays at ${LISTED_NOTES}; each new note shows only as the former top row moving down by one, and the palette note can't be told apart from the other rows; the edit proves that the top row is the newest note of the workspace`,
			);
		}
		const expectListed = async (expected: number): Promise<void> => {
			if (isCompact) return;
			const listed = await notes.count();
			const shown = Math.min(expected, LISTED_NOTES);
			if (listed !== shown)
				throw new Error(`listed notes: expected ${shown}, got ${listed}`);
		};
		// Every row reads "Notiz ohne Titel", so a new note on top shows only as the
		// former top row (kept by React under its key) becoming the second row.
		const topRow = async (): Promise<Row | null> =>
			isCompact || (await notes.count()) === 0
				? null
				: notes.first().elementHandle();
		const expectPushedDown = async (formerTop: Row | null): Promise<void> => {
			if (formerTop === null) return;
			const isSecond = await notes
				.nth(1)
				.evaluate((row, former) => row === former, formerTop, {
					timeout: 1_000,
				});
			if (!isSecond)
				throw new Error(
					"the former top row is not the second row, so no new note came on top (the journey assumes noteOrder newestFirst)",
				);
		};

		const topBeforePalette = await topRow();
		await page.getByRole("button", { name: "Commands" }).click();
		await page.getByRole("combobox", { name: "Commands suchen" }).fill("Notiz");
		await capture("command-palette");
		await page.getByRole("option", { name: /Notiz anlegen/ }).click();
		await proves(
			"the command Notiz anlegen adds a note on top of the list and to the database",
			async () => {
				await page
					.getByText("Notiz anlegen: erledigt.")
					.waitFor({ timeout: 1_000 });
				await expectListed(listedBefore + 1);
				await expectPushedDown(topBeforePalette);
				const rows = await noteRows(query, state.WORKSPACE_ID);
				if (rows !== rowsBefore + 1)
					throw new Error(`note rows: ${rowsBefore} -> ${rows}`);
			},
		);

		const topBeforeShortcut = await topRow();
		await page.keyboard.press("Alt+Shift+N");
		await proves(
			"the shortcut Alt+Shift+N adds a second note on top",
			async () => {
				await expectListed(listedBefore + 2);
				await expectPushedDown(topBeforeShortcut);
				const rows = await noteRows(query, state.WORKSPACE_ID);
				if (rows !== rowsBefore + 2)
					throw new Error(`note rows: ${rowsBefore} -> ${rows}`);
			},
		);
		await capture("two-notes-added");

		if (isCompact) return;
		const newestId = await newestNoteId(query, state.WORKSPACE_ID);

		// The working copy ("Arbeitsstand der Notiz") stays in the browser; the content is what the instance saves.
		const content = `Tag und veröffentlichen ${state.RUN_ID} ${Date.now()}`;
		const body = page.getByRole("textbox", { name: "Inhalt der Notiz" });
		await notes.first().click();
		await body.fill(content);
		await proves(
			"the edited content is saved in the row of the newest note, the one on top of the list",
			async () => {
				const rows = await query(
					`SELECT id FROM ${NOTE_TABLE} WHERE body = '${content}'`,
				);
				if (rows.length !== 1)
					throw new Error(
						`${rows.length} note rows hold the body "${content}", expected 1`,
					);
				const editedId = String(rows[0]?.id);
				if (editedId !== newestId)
					throw new Error(
						`the edited note is ${editedId}, but the newest note of the workspace is ${newestId}`,
					);
			},
		);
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
