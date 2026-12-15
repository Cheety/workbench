import type { Harness, Journey, Locator } from "../drive.ts";

const PLUGIN = "workbench/reference";
const BUILT_IN = ["workbench/default-layout", PLUGIN, "workbench/tasks"];

/** `core.plugins.active` of workbench/reference; a missing row is an error, not "inactive". */
async function storedActive({ query }: Harness): Promise<boolean> {
	const [row] = await query(
		"SELECT active FROM core.plugins WHERE publisher = 'workbench' AND name = 'reference'",
	);
	if (typeof row?.active !== "boolean")
		throw new Error(`core.plugins has no row for ${PLUGIN}`);
	return row.active;
}

async function succeeded(
	{ query }: Harness,
	operation: string,
): Promise<number> {
	const [row] = await query(
		`SELECT count(*)::int AS n FROM core.audit_entries
		WHERE operation = '${operation}' AND result = 'succeeded' AND subject_plugin = '${PLUGIN}'`,
	);
	return Number(row?.n ?? 0);
}

/** The text of the column "Zustand" (fourth cell) of a row in "Installierte Plugins". */
async function stateOf(row: Locator): Promise<string> {
	const cells = await row.getByRole("cell").allTextContents();
	return cells[3]?.trim() ?? "";
}

const journey: Journey = {
	title:
		"See the installed plugins, deactivate workbench/reference (restart pending) and activate it again (none pending), without restarting",
	session: "admin",
	async run(h) {
		const { page, state, capture, proves } = h;
		const table = page.getByRole("table", { name: "Installierte Plugins" });
		const rowOf = (plugin: string) =>
			table.getByRole("row", {
				name: new RegExp(`^${plugin.replace("/", " ")} `),
			});
		const row = rowOf(PLUGIN);

		await page.goto(`${state.URL}?page=plugins`);
		await proves(
			"the table lists the built-in plugins and no restart is pending",
			async () => {
				for (const plugin of BUILT_IN) {
					await rowOf(plugin).waitFor({ timeout: 1_000 });
				}
				await page
					.getByText("Kein Neustart steht aus.")
					.waitFor({ timeout: 1_000 });
			},
		);
		await capture("plugins-list");

		const deactivationsBefore = await succeeded(h, "core.deactivatePlugin");
		await page.getByRole("button", { name: `${PLUGIN} deaktivieren` }).click();
		await proves(
			"deactivating marks the row and the status as waiting for a restart and stores it",
			async () => {
				await row
					.getByText("Inaktiv nach dem Neustart")
					.waitFor({ timeout: 1_000 });
				await page
					.getByText("Ein Neustart steht aus:", { exact: false })
					.waitFor({ timeout: 1_000 });
				if (await storedActive(h))
					throw new Error("core.plugins still marks it active");
				const after = await succeeded(h, "core.deactivatePlugin");
				if (after !== deactivationsBefore + 1)
					throw new Error(
						`succeeded core.deactivatePlugin: ${deactivationsBefore} -> ${after}`,
					);
			},
		);
		await capture("restart-pending");

		const activationsBefore = await succeeded(h, "core.activatePlugin");
		await page.getByRole("button", { name: `${PLUGIN} aktivieren` }).click();
		await proves(
			"activating it again says no restart is pending for it, marks the row 'Aktiv', stores it and leaves no restart pending",
			async () => {
				await page
					.getByRole("status")
					.filter({
						hasText: `${PLUGIN} ist wieder als aktiv markiert; dafür steht kein Neustart aus.`,
					})
					.waitFor({ timeout: 1_000 });
				await page
					.getByText("Kein Neustart steht aus.")
					.waitFor({ timeout: 1_000 });
				const rowState = await stateOf(row);
				if (rowState !== "Aktiv")
					throw new Error(`Zustand: "${rowState}" (expected "Aktiv")`);
				if (!(await storedActive(h)))
					throw new Error("core.plugins does not mark it active");
				const after = await succeeded(h, "core.activatePlugin");
				if (after !== activationsBefore + 1)
					throw new Error(
						`succeeded core.activatePlugin: ${activationsBefore} -> ${after}`,
					);
			},
		);
		await capture("activated-again");
	},
};

export default journey;
