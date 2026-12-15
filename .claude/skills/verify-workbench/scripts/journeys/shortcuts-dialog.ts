import type { Harness, Journey, Locator, Page } from "../drive.ts";

const COMMAND = "Notiz anlegen";
const COMMAND_ID = "workbench/reference.createNote";
const OTHER_COMMAND = "Zusammenfassung der Referenz zeigen";
const OTHER_COMMAND_ID = "workbench/reference.showSummary";
const DEFAULT_KEYS = "Alt+Shift+N";
const OWN_KEYS = "Alt+Shift+M";

/** The admin's own shortcut for `command` (`null`: none on purpose), `undefined` without a row. */
async function ownShortcut(
	{ query, state }: Harness,
	command: string,
): Promise<string | null | undefined> {
	const [row] = await query(
		`SELECT shortcut FROM core.shortcuts
		WHERE actor_kind = 'user' AND actor_id = '${state.ADMIN_ID}' AND command = '${command}'`,
	);
	if (row === undefined) return undefined;
	return typeof row.shortcut === "string" ? row.shortcut : null;
}

/** Tolerance for subpixel rounding of layout boxes. */
const PIXEL_SLACK = 1;

/**
 * What of `dialog` reaches past its left or right edge or overflows itself
 * horizontally, plus horizontal scrolling of the page; empty when everything
 * fits (WCAG 2.2 SC 1.4.10 Reflow).
 */
async function horizontalOverflow(
	page: Page,
	dialog: Locator,
): Promise<string[]> {
	const problems = await dialog.evaluate((root, slack) => {
		const found: string[] = [];
		const box = root.getBoundingClientRect();
		const name = (element: Element) =>
			`${element.tagName.toLowerCase()} "${(element.textContent ?? "").trim().slice(0, 60)}"`;
		if (root.scrollWidth > root.clientWidth + slack)
			found.push(
				`the dialog scrolls horizontally (${root.scrollWidth} > ${root.clientWidth})`,
			);
		for (const element of root.querySelectorAll("*")) {
			const rect = element.getBoundingClientRect();
			if (rect.width === 0 || rect.height === 0) continue;
			const past = Math.max(box.left - rect.left, rect.right - box.right);
			if (past > slack)
				found.push(
					`${name(element)} reaches ${Math.round(past)} px past the dialog edge`,
				);
			if (
				element instanceof HTMLElement &&
				getComputedStyle(element).position !== "absolute" &&
				element.scrollWidth > element.clientWidth + slack &&
				element.clientWidth > 0
			)
				found.push(
					`${name(element)} overflows itself (${element.scrollWidth} > ${element.clientWidth})`,
				);
		}
		return found;
	}, PIXEL_SLACK);
	const pageWidth = await page.evaluate(() => ({
		scroll: document.documentElement.scrollWidth,
		inner: window.innerWidth,
	}));
	if (pageWidth.scroll > pageWidth.inner + PIXEL_SLACK)
		problems.push(
			`the page scrolls horizontally (${pageWidth.scroll} > ${pageWidth.inner})`,
		);
	return problems;
}

/** Labels of the buttons in `dialog` that take more than one line. */
async function wrappedButtonLabels(dialog: Locator): Promise<string[]> {
	return dialog.evaluate((root) => {
		const wrapped: string[] = [];
		for (const button of root.querySelectorAll("button")) {
			const range = document.createRange();
			range.selectNodeContents(button);
			const lines = new Set(
				[...range.getClientRects()]
					.filter((rect) => rect.width > 0)
					.map((rect) => Math.round(rect.top)),
			);
			if (lines.size > 1)
				wrapped.push(
					`"${(button.textContent ?? "").trim()}" (${lines.size} lines)`,
				);
		}
		return wrapped;
	});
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
	const leftover = await ownShortcut(h, COMMAND_ID);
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
	const stored = await ownShortcut(h, COMMAND_ID);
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
		const row = shortcuts
			.getByRole("listitem")
			.filter({ has: page.getByText(COMMAND, { exact: true }) });
		const ownKeyShown = row.getByText(/, dein eigenes$/);
		const useDefault = row.getByRole("button", {
			name: `Default-Kürzel von ${COMMAND} verwenden`,
		});
		const expectGone = async (what: string, locator: typeof row) => {
			const count = await locator.count();
			if (count !== 0) throw new Error(`${what} still shown (${count})`);
		};
		const provesDialogFits = (state: string) =>
			proves(
				`${state}: every text and button of the dialog stays inside it, nothing scrolls horizontally`,
				async () => {
					const problems = await horizontalOverflow(page, shortcuts);
					if (problems.length > 0) throw new Error(problems.join("\n"));
				},
			);
		const expectNothingStoredFor = async (command: string) => {
			const stored = await ownShortcut(h, command);
			if (stored !== undefined)
				throw new Error(
					`core.shortcuts holds ${String(stored)} for ${command}`,
				);
		};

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
			`the dialog lists ${COMMAND} with its default ${DEFAULT_KEYS}`,
			async () => {
				await row
					.getByText(DEFAULT_KEYS, { exact: true })
					.waitFor({ timeout: 1_000 });
				await expectGone("an own key", ownKeyShown);
				await expectGone("the default button", useDefault);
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
				await row
					.getByText(`${OWN_KEYS}, dein eigenes`, { exact: true })
					.waitFor({ timeout: 1_000 });
				const stored = await ownShortcut(h, COMMAND_ID);
				if (stored !== OWN_KEYS)
					throw new Error(`core.shortcuts holds ${String(stored)}`);
			},
		);
		await provesDialogFits("with an own shortcut");
		await capture("own-shortcut-saved");

		await shortcuts
			.getByRole("button", { name: `Tastenkürzel von ${OTHER_COMMAND} ändern` })
			.click();
		await page.keyboard.press(OWN_KEYS);
		await proves("a key another command holds is refused", async () => {
			await shortcuts
				.getByText(`${OWN_KEYS} ist schon das Tastenkürzel von ${COMMAND}.`)
				.waitFor({ timeout: 1_000 });
			await expectNothingStoredFor(OTHER_COMMAND_ID);
		});
		await page.keyboard.press("Control+K");
		await proves("Ctrl+K is refused as reserved for the palette", async () => {
			await shortcuts
				.getByText("Ctrl+K öffnet die Commands und lässt sich nicht wählen.")
				.waitFor({ timeout: 1_000 });
			await expectGone(
				"the palette",
				page.getByRole("combobox", { name: "Commands suchen" }),
			);
			await expectNothingStoredFor(OTHER_COMMAND_ID);
		});
		await provesDialogFits("with refused keys");
		if (h.viewport === "desktop")
			await proves(
				"at desktop width every button label of the dialog stays on one line",
				async () => {
					const wrapped = await wrappedButtonLabels(shortcuts);
					if (wrapped.length > 0) throw new Error(wrapped.join("\n"));
				},
			);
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
		await row
			.getByText(`${OWN_KEYS}, dein eigenes`, { exact: true })
			.waitFor({ timeout: 5_000 });
		await useDefault.click();
		await proves(
			"using the default again removes the own shortcut",
			async () => {
				// The dialog empties its status on closing, so this one answers the click.
				await status.waitFor({ timeout: 1_000 });
				await row
					.getByText(DEFAULT_KEYS, { exact: true })
					.waitFor({ timeout: 1_000 });
				await expectGone("the own key", ownKeyShown);
				await expectGone("the default button", useDefault);
				await expectNothingStoredFor(COMMAND_ID);
			},
		);
		await capture("default-restored");
		await shortcuts.getByRole("button", { name: "Schließen" }).click();
	},
};

export default journey;
