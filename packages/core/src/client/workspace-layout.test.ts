import { describe, expect, test } from "bun:test";
import { Orientation } from "dockview-react";
import type { ArrangedRegions } from "./docking/docking-layout.ts";
import type { SavedLayout, Workspace } from "./workspace-api.ts";
import {
	type ShownLayout,
	WorkspaceLayout,
	type WorkspaceLayoutApi,
	type WorkspaceLayoutState,
} from "./workspace-layout.ts";

const DEFAULT = { plugin: "default-layout", component: () => null };

const BOARD = { plugin: "board-layout", component: () => null };

const ACCOUNTS: Workspace = {
	id: "00000000-0000-4000-8000-00000000acc0",
	name: "Accounts",
};

const TRAVEL: Workspace = {
	id: "00000000-0000-4000-8000-0000000074a1",
	name: "Travel",
};

const BOARD_IN_SIDEBAR: SavedLayout = {
	layoutPlugin: "board-layout",
	regions: { sidebar: { panels: { "reference.overview": {} } } },
};

const MOVED_REGIONS: ArrangedRegions = {
	main: {
		grid: {
			root: { type: "branch", data: [] },
			width: 800,
			height: 600,
			orientation: Orientation.HORIZONTAL,
		},
		panels: {},
	},
};

type Pending<T> = {
	readonly promise: Promise<T>;
	resolve(value: T): void;
	reject(error: Error): void;
};

function pending<T>(): Pending<T> {
	let resolve: (value: T) => void = () => {};
	let reject: (error: Error) => void = () => {};
	const promise = new Promise<T>((onResolved, onRejected) => {
		resolve = onResolved;
		reject = onRejected;
	});
	return { promise, resolve, reject };
}

type Instance = {
	readonly workspaces: readonly Workspace[];
	readonly layouts: Readonly<Record<string, SavedLayout>>;
	readonly isSaveRefused?: boolean;
};

function instanceApi({ workspaces, layouts, isSaveRefused }: Instance) {
	const saved: { workspace: string; layout: SavedLayout }[] = [];
	const api: WorkspaceLayoutApi = {
		listWorkspaces: async () => workspaces,
		findLayout: async (workspace) => layouts[workspace] ?? null,
		saveLayout: async (workspace, layout) => {
			if (isSaveRefused === true)
				throw new Error("the instance refused the layout");
			saved.push({ workspace, layout });
		},
	};
	return { api, saved };
}

function shown(state: WorkspaceLayoutState): ShownLayout {
	if (state.kind !== "shown") throw new Error(`the layout is ${state.kind}`);
	return state;
}

async function settled(): Promise<void> {
	for (let turn = 0; turn < 10; turn++) await Promise.resolve();
}

async function shownLayout(
	instance: Instance,
	inAddress: string | null,
	layouts = [DEFAULT, BOARD],
) {
	const { api, saved } = instanceApi(instance);
	const workspaceLayout = new WorkspaceLayout({
		api,
		layouts,
		onChange: () => {},
	});
	workspaceLayout.start(inAddress);
	await settled();
	return { workspaceLayout, saved };
}

describe("the layout the shell shows for a workspace", () => {
	test("shows the workspace the address names, with the layout saved for it", async () => {
		const { workspaceLayout } = await shownLayout(
			{
				workspaces: [ACCOUNTS, TRAVEL],
				layouts: { [TRAVEL.id]: BOARD_IN_SIDEBAR },
			},
			TRAVEL.id,
		);

		expect(workspaceLayout.state).toMatchObject({
			kind: "shown",
			workspaces: [ACCOUNTS, TRAVEL],
			workspace: TRAVEL.id,
			layout: BOARD,
			saved: BOARD_IN_SIDEBAR.regions,
		});
	});

	test("shows the first workspace when the address names none of the user", async () => {
		const { workspaceLayout } = await shownLayout(
			{ workspaces: [ACCOUNTS, TRAVEL], layouts: {} },
			"00000000-0000-4000-8000-000000000000",
		);

		expect(workspaceLayout.state).toMatchObject({
			kind: "shown",
			workspace: ACCOUNTS.id,
			layout: DEFAULT,
			saved: null,
		});
	});

	test("names the plugin whose saved layout replaces the default layout", async () => {
		const { workspaceLayout } = await shownLayout(
			{ workspaces: [ACCOUNTS], layouts: { [ACCOUNTS.id]: BOARD_IN_SIDEBAR } },
			null,
		);

		expect(workspaceLayout.state).toMatchObject({
			replacingPlugin: "board-layout",
		});
	});

	test("names no plugin while the default layout shows", async () => {
		const { workspaceLayout } = await shownLayout(
			{ workspaces: [ACCOUNTS], layouts: {} },
			null,
		);

		expect(workspaceLayout.state).toMatchObject({ replacingPlugin: null });
	});

	test("says that no layout is active without a layout plugin", async () => {
		const { workspaceLayout } = await shownLayout(
			{ workspaces: [ACCOUNTS], layouts: {} },
			null,
			[],
		);

		expect(workspaceLayout.state).toEqual({ kind: "no_layout" });
	});

	test("resets to the default layout in its default arrangement, even while another plugin's layout shows", async () => {
		const { workspaceLayout } = await shownLayout(
			{ workspaces: [ACCOUNTS], layouts: { [ACCOUNTS.id]: BOARD_IN_SIDEBAR } },
			null,
		);

		workspaceLayout.reset();

		expect(workspaceLayout.state).toMatchObject({
			kind: "shown",
			workspace: ACCOUNTS.id,
			layout: DEFAULT,
			replacingPlugin: null,
			saved: null,
		});
	});

	test("arranges anew on a reset, even when the default arrangement already shows", async () => {
		const { workspaceLayout } = await shownLayout(
			{ workspaces: [ACCOUNTS], layouts: {} },
			null,
		);
		const before = shown(workspaceLayout.state).arrangement;

		workspaceLayout.reset();

		expect(shown(workspaceLayout.state).arrangement).not.toBe(before);
	});

	test("switches to the layout saved for another workspace", async () => {
		const { workspaceLayout } = await shownLayout(
			{
				workspaces: [ACCOUNTS, TRAVEL],
				layouts: { [TRAVEL.id]: BOARD_IN_SIDEBAR },
			},
			ACCOUNTS.id,
		);

		workspaceLayout.switchWorkspace(TRAVEL.id);
		await settled();

		expect(workspaceLayout.state).toMatchObject({
			workspace: TRAVEL.id,
			layout: BOARD,
		});
	});

	test("ignores the layout of a workspace the user has switched away from", async () => {
		const accountsLayout = pending<SavedLayout | null>();
		const workspaceLayout = new WorkspaceLayout({
			api: {
				listWorkspaces: async () => [ACCOUNTS, TRAVEL],
				findLayout: (workspace) =>
					workspace === ACCOUNTS.id
						? accountsLayout.promise
						: Promise.resolve(null),
				saveLayout: async () => {},
			},
			layouts: [DEFAULT, BOARD],
			onChange: () => {},
		});
		workspaceLayout.start(ACCOUNTS.id);
		await settled();
		workspaceLayout.switchWorkspace(TRAVEL.id);
		await settled();

		accountsLayout.resolve(BOARD_IN_SIDEBAR);
		await settled();

		expect(workspaceLayout.state).toMatchObject({
			workspace: TRAVEL.id,
			layout: DEFAULT,
		});
	});

	test("fails when the instance does not list the workspaces", async () => {
		const workspaceLayout = new WorkspaceLayout({
			api: {
				listWorkspaces: () => Promise.reject(new Error("unreachable")),
				findLayout: async () => null,
				saveLayout: async () => {},
			},
			layouts: [DEFAULT],
			onChange: () => {},
		});

		workspaceLayout.start(null);
		await settled();

		expect(workspaceLayout.state).toEqual({ kind: "failed" });
	});

	test("reports each change of its state", async () => {
		const reported: string[] = [];
		const { api } = instanceApi({ workspaces: [ACCOUNTS], layouts: {} });
		const workspaceLayout = new WorkspaceLayout({
			api,
			layouts: [DEFAULT],
			onChange: (state) => reported.push(state.kind),
		});

		workspaceLayout.start(null);
		await settled();

		expect(reported.at(-1)).toBe("shown");
	});
});

describe("saving the arrangement the user makes in a workspace", () => {
	test("saves the arrangement with the plugin of the layout shown", async () => {
		const { workspaceLayout, saved } = await shownLayout(
			{ workspaces: [ACCOUNTS], layouts: { [ACCOUNTS.id]: BOARD_IN_SIDEBAR } },
			null,
		);

		workspaceLayout.save(MOVED_REGIONS);
		await settled();

		expect(saved).toEqual([
			{
				workspace: ACCOUNTS.id,
				layout: { layoutPlugin: "board-layout", regions: MOVED_REGIONS },
			},
		]);
	});

	test("saves the arrangement after a reset with the default layout plugin", async () => {
		const { workspaceLayout, saved } = await shownLayout(
			{ workspaces: [ACCOUNTS], layouts: { [ACCOUNTS.id]: BOARD_IN_SIDEBAR } },
			null,
		);
		workspaceLayout.reset();

		workspaceLayout.save(MOVED_REGIONS);
		await settled();

		expect(saved).toEqual([
			{
				workspace: ACCOUNTS.id,
				layout: { layoutPlugin: "default-layout", regions: MOVED_REGIONS },
			},
		]);
	});

	test("saves nothing when the user is in no workspace", async () => {
		const { workspaceLayout, saved } = await shownLayout(
			{ workspaces: [], layouts: {} },
			null,
		);

		workspaceLayout.save(MOVED_REGIONS);
		await settled();

		expect([workspaceLayout.state, saved]).toMatchObject([
			{ kind: "shown", workspace: null },
			[],
		]);
	});

	test("says when the arrangement could not be saved", async () => {
		const { workspaceLayout } = await shownLayout(
			{ workspaces: [ACCOUNTS], layouts: {}, isSaveRefused: true },
			null,
		);

		workspaceLayout.save(MOVED_REGIONS);
		await settled();

		expect(workspaceLayout.state).toMatchObject({ isSaveFailed: true });
	});
});
