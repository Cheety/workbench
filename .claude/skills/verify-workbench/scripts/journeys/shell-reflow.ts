import type { Harness, Journey } from "../drive.ts";

type Fit = {
	readonly overflow: number;
	readonly isLogOutInViewport: boolean;
	readonly isLogOutHitByPointer: boolean;
	readonly controlsOutsideViewport: readonly string[];
	readonly viewButtonsOutsideNavigation: readonly string[];
};

/**
 * Measures the page as a user sees it once "Abmelden" is scrolled into view (below md the stacked shell scrolls
 * vertically): horizontal overflow of the document, whether "Abmelden" lies
 * fully in the viewport and is the element a pointer at its centre hits, every visible control that sticks out of the
 * viewport, and every "… öffnen" button that sticks out of the navigation.
 */
async function measureFit(page: Harness["page"]): Promise<Fit> {
	return page.evaluate(() => {
		const viewport = document.documentElement.clientWidth;
		const label = (element: Element): string =>
			(
				element.getAttribute("aria-label") ??
				element.textContent ??
				element.tagName
			)
				.trim()
				.slice(0, 60);
		const visible = (element: Element): boolean => element.checkVisibility();
		const buttons = [...document.querySelectorAll("button")];
		const logOut = buttons.find(
			(element) => element.textContent?.trim() === "Abmelden",
		);
		const box = logOut?.getBoundingClientRect();
		const hit =
			box === undefined
				? null
				: document.elementFromPoint(
						box.left + box.width / 2,
						box.top + box.height / 2,
					);
		const navigation = document.querySelector('nav[aria-label="Navigation"]');
		const around = navigation?.getBoundingClientRect();
		return {
			overflow: document.documentElement.scrollWidth - viewport,
			isLogOutInViewport:
				box !== undefined &&
				box.left >= 0 &&
				box.right <= viewport &&
				box.top >= 0 &&
				box.bottom <= window.innerHeight,
			isLogOutHitByPointer:
				logOut !== undefined && hit !== null && logOut.contains(hit),
			controlsOutsideViewport: [
				...document.querySelectorAll("button, a[href], input, select"),
			]
				.filter(visible)
				.filter((element) => {
					const own = element.getBoundingClientRect();
					return own.left < -1 || own.right > viewport + 1;
				})
				.map(label),
			viewButtonsOutsideNavigation:
				navigation === null || around === undefined
					? ["no navigation"]
					: [...navigation.querySelectorAll("button")]
							.filter(visible)
							.filter((element) => {
								const own = element.getBoundingClientRect();
								return (
									own.left < around.left - 1 || own.right > around.right + 1
								);
							})
							.map(label),
		};
	});
}

async function provesFit(
	harness: Pick<Harness, "page" | "proves">,
	where: string,
): Promise<void> {
	await harness.proves(
		`${where}: no horizontal overflow, "Abmelden" in the viewport and reachable by pointer, every control in the viewport, every view button in the navigation`,
		async () => {
			await harness.page
				.getByRole("button", { name: "Abmelden" })
				.scrollIntoViewIfNeeded({ timeout: 1_000 });
			const fit = await measureFit(harness.page);
			const expected: Fit = {
				overflow: 0,
				isLogOutInViewport: true,
				isLogOutHitByPointer: true,
				controlsOutsideViewport: [],
				viewButtonsOutsideNavigation: [],
			};
			if (JSON.stringify(fit) !== JSON.stringify(expected))
				throw new Error(JSON.stringify(fit));
		},
	);
}

const journey: Journey = {
	title:
		"The shell fits the viewport in a workspace with open views, a long published layout name and the opened layout",
	session: "admin",
	async run({ page, viewport, state, capture, proves, query }) {
		await page.goto(state.URL);
		await proves(
			"the shell shows its landmarks and the signed-in user",
			async () => {
				await page.getByRole("banner").waitFor({ timeout: 1_000 });
				await page
					.getByRole("navigation", { name: "Navigation" })
					.waitFor({ timeout: 1_000 });
				await page.getByRole("main").waitFor({ timeout: 1_000 });
				await page
					.getByRole("complementary", { name: "Rechte Sidebar" })
					.waitFor({ timeout: 1_000 });
				await page
					.getByText(`Angemeldet als ${state.ADMIN_NAME}`)
					.waitFor({ timeout: 1_000 });
				await page
					.getByRole("combobox", { name: "Workspace" })
					.waitFor({ timeout: 1_000 });
			},
		);
		await capture("shell");
		await provesFit({ page, proves }, "the shell");

		await page.getByRole("button", { name: "Referenz öffnen" }).click();
		await page
			.getByRole("button", { name: "Referenz-Zusammenfassung öffnen" })
			.click();
		await proves("both reference views are open", async () => {
			await page
				.getByRole("region", { name: "Referenz" })
				.first()
				.waitFor({ timeout: 1_000 });
			await page
				.getByRole("region", { name: "Referenz-Zusammenfassung" })
				.first()
				.waitFor({ timeout: 1_000 });
		});
		await capture("views-open");
		await provesFit({ page, proves }, "with both views open");

		const layoutName = `Reflow-${viewport}-`.padEnd(100, "x");
		const published = async (): Promise<number> => {
			const rows = await query(
				`SELECT count(*)::int AS n FROM core.workspace_layouts WHERE name = '${layoutName}' AND workspace_id = '${state.WORKSPACE_ID}'`,
			);
			return Number(rows[0]?.n);
		};
		await page
			.getByRole("textbox", { name: "Name des Workspace-Layouts" })
			.fill(layoutName);
		await page.getByRole("button", { name: "Layout veröffentlichen" }).click();
		await proves(
			"publishing a layout with a 100-character name confirms it and stores one row",
			async () => {
				await page
					.getByText(`Als Workspace-Layout „${layoutName}“ veröffentlicht.`)
					.waitFor({ timeout: 1_000 });
				const rows = await published();
				if (rows !== 1) throw new Error(`workspace_layouts rows: ${rows}`);
			},
		);
		await page
			.getByText(`Als Workspace-Layout „${layoutName}“ veröffentlicht.`)
			.scrollIntoViewIfNeeded();
		await capture("layout-published");
		await provesFit({ page, proves }, "after publishing");

		await page
			.getByRole("navigation", { name: "Workspace-Layouts" })
			.getByRole("link", { name: layoutName })
			.click();
		await proves("the published layout opens from its link", async () => {
			await page
				.getByRole("button", { name: "Als Kopie übernehmen" })
				.waitFor({ timeout: 1_000 });
			await page
				.getByText(`Das Workspace-Layout „${layoutName}“ ist geöffnet.`, {
					exact: false,
				})
				.waitFor({ timeout: 1_000 });
		});
		await capture("layout-opened");
		await provesFit({ page, proves }, "with the long-named layout opened");

		await page.getByRole("link", { name: "Plugins verwalten" }).click();
		await proves(
			'"Plugins verwalten" leads to the plugin administration',
			async () => {
				if (new URL(page.url()).searchParams.get("page") !== "plugins")
					throw new Error(page.url());
				await page
					.getByText("Kein Neustart steht aus.")
					.or(page.getByText("Ein Neustart steht aus", { exact: false }))
					.first()
					.waitFor({ timeout: 1_000 });
			},
		);
		await capture("plugin-administration");
	},
};

export default journey;
