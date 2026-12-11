import { describe, expect, test } from "bun:test";
import { type WorkspaceId, workspaceId } from "@workbench/sdk/client";
import { UnexpectedResponseError } from "./session.ts";
import type {
	OpenedWorkspaceLayout,
	SavedLayout,
	Workspace,
	WorkspaceLayoutKey,
	WorkspaceLayoutPublication,
	WorkspaceLayoutSummary,
} from "./workspace-api.ts";
import {
	type Address,
	chooseLayout,
	type ShownLayout,
	WorkspaceLayout,
	type WorkspaceLayoutApi,
	type WorkspaceLayoutState,
} from "./workspace-layout.ts";

const DEFAULT = { plugin: "workbench/default-layout", component: () => null };

const BOARD = { plugin: "acme/board-layout", component: () => null };

const ACCOUNTS: Workspace = {
	id: workspaceId("00000000-0000-4000-8000-00000000acc0"),
	name: "Accounts",
};

const TRAVEL: Workspace = {
	id: workspaceId("00000000-0000-4000-8000-0000000074a1"),
	name: "Travel",
};

const BOARD_IN_SIDEBAR: SavedLayout = {
	layoutPlugin: "acme/board-layout",
	regions: { sidebar: { panels: { "workbench/reference.overview": {} } } },
};

const MOVED_REGIONS = { main: { panels: {} } };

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

const REVIEW: OpenedWorkspaceLayout = {
	id: "00000000-0000-4000-8000-0000000e0001",
	name: "Review",
	layoutPlugin: "acme/board-layout",
	publishedAt: "2026-11-26T08:00:00.000Z",
	regions: { sidebar: { panels: { "workbench/reference.review": {} } } },
};

const REVIEW_SUMMARY: WorkspaceLayoutSummary = {
	id: REVIEW.id,
	name: REVIEW.name,
	layoutPlugin: REVIEW.layoutPlugin,
	publishedAt: REVIEW.publishedAt,
};

const NO_WORKSPACE_LAYOUT_OPERATIONS = {
	listWorkspaceLayouts: async () => [],
	findWorkspaceLayout: async () => null,
	adoptWorkspaceLayout: async () => {},
	publishLayout: async (): Promise<WorkspaceLayoutPublication> => ({
		kind: "forbidden",
	}),
} satisfies Partial<WorkspaceLayoutApi>;

type Instance = {
	readonly workspaces: readonly Workspace[];
	readonly layouts: Readonly<Record<string, SavedLayout>>;
	readonly isSaveRefused?: boolean;
	readonly workspaceLayouts?: Readonly<
		Record<string, readonly OpenedWorkspaceLayout[]>
	>;
	readonly publishing?: () => Promise<WorkspaceLayoutPublication>;
};

type Published = {
	readonly workspace: WorkspaceId;
	readonly name: string;
	readonly layout: SavedLayout;
};

function instanceApi({
	workspaces,
	layouts,
	isSaveRefused,
	workspaceLayouts = {},
	publishing,
}: Instance) {
	const saved: { workspace: WorkspaceId; layout: SavedLayout }[] = [];
	const adopted: WorkspaceLayoutKey[] = [];
	const published: Published[] = [];
	const api: WorkspaceLayoutApi = {
		listWorkspaces: async () => workspaces,
		findLayout: async (workspace) => layouts[workspace] ?? null,
		saveLayout: async (workspace, layout) => {
			if (isSaveRefused === true)
				throw new Error("the instance refused the layout");
			saved.push({ workspace, layout });
		},
		listWorkspaceLayouts: async (workspace) =>
			(workspaceLayouts[workspace] ?? []).map(
				({ id, name, layoutPlugin, publishedAt }) => ({
					id,
					name,
					layoutPlugin,
					publishedAt,
				}),
			),
		findWorkspaceLayout: async ({ workspace, workspaceLayout }) =>
			(workspaceLayouts[workspace] ?? []).find(
				(found) => found.id === workspaceLayout,
			) ?? null,
		adoptWorkspaceLayout: async (key) => {
			adopted.push(key);
		},
		publishLayout: (workspace, name, layout) => {
			published.push({ workspace, name, layout });
			return (
				publishing?.() ??
				Promise.resolve({
					kind: "published",
					workspaceLayout: {
						id: "00000000-0000-4000-8000-0000000e0002",
						name,
						layoutPlugin: layout.layoutPlugin,
						publishedAt: "2026-11-26T09:00:00.000Z",
					},
				})
			);
		},
	};
	return { api, saved, adopted, published };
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
	return shownAddress(
		instance,
		{ workspace: inAddress, workspaceLayout: null },
		layouts,
	);
}

async function shownAddress(
	instance: Instance,
	address: Address,
	layouts = [DEFAULT, BOARD],
) {
	const { api, saved, adopted, published } = instanceApi(instance);
	const workspaceLayout = new WorkspaceLayout({
		api,
		layouts,
		reportError: () => {},
	});
	workspaceLayout.start(address);
	await settled();
	return { workspaceLayout, saved, adopted, published };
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

		expect(workspaceLayout.getSnapshot()).toMatchObject({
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

		expect(workspaceLayout.getSnapshot()).toMatchObject({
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

		expect(workspaceLayout.getSnapshot()).toMatchObject({
			replacingPlugin: "acme/board-layout",
		});
	});

	test("names no plugin while the default layout shows", async () => {
		const { workspaceLayout } = await shownLayout(
			{ workspaces: [ACCOUNTS], layouts: {} },
			null,
		);

		expect(workspaceLayout.getSnapshot()).toMatchObject({
			replacingPlugin: null,
		});
	});

	test("says that no layout is active without a layout plugin", async () => {
		const { workspaceLayout } = await shownLayout(
			{ workspaces: [ACCOUNTS], layouts: {} },
			null,
			[],
		);

		expect(workspaceLayout.getSnapshot()).toEqual({ kind: "no_layout" });
	});

	test("resets to the default layout in its default arrangement, even while another plugin's layout shows", async () => {
		const { workspaceLayout } = await shownLayout(
			{ workspaces: [ACCOUNTS], layouts: { [ACCOUNTS.id]: BOARD_IN_SIDEBAR } },
			null,
		);

		workspaceLayout.reset();

		expect(workspaceLayout.getSnapshot()).toMatchObject({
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
		const before = shown(workspaceLayout.getSnapshot()).arrangement;

		workspaceLayout.reset();

		expect(shown(workspaceLayout.getSnapshot()).arrangement).not.toBe(before);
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

		expect(workspaceLayout.getSnapshot()).toMatchObject({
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
				...NO_WORKSPACE_LAYOUT_OPERATIONS,
			},
			layouts: [DEFAULT, BOARD],
			reportError: () => {},
		});
		workspaceLayout.start({ workspace: ACCOUNTS.id, workspaceLayout: null });
		await settled();
		workspaceLayout.switchWorkspace(TRAVEL.id);
		await settled();

		accountsLayout.resolve(BOARD_IN_SIDEBAR);
		await settled();

		expect(workspaceLayout.getSnapshot()).toMatchObject({
			workspace: TRAVEL.id,
			layout: DEFAULT,
		});
	});

	test("keeps showing the workspace the user switched to when the layout of the one left fails to load", async () => {
		const accountsLayout = pending<SavedLayout | null>();
		const workspaceLayout = new WorkspaceLayout({
			api: {
				listWorkspaces: async () => [ACCOUNTS, TRAVEL],
				findLayout: (workspace) =>
					workspace === ACCOUNTS.id
						? accountsLayout.promise
						: Promise.resolve(null),
				saveLayout: async () => {},
				...NO_WORKSPACE_LAYOUT_OPERATIONS,
			},
			layouts: [DEFAULT, BOARD],
			reportError: () => {},
		});
		workspaceLayout.start({ workspace: ACCOUNTS.id, workspaceLayout: null });
		await settled();
		workspaceLayout.switchWorkspace(TRAVEL.id);
		await settled();

		accountsLayout.reject(new Error("unreachable"));
		await settled();

		expect(workspaceLayout.getSnapshot()).toMatchObject({
			kind: "shown",
			workspace: TRAVEL.id,
		});
	});

	test("fails when the instance does not list the workspaces", async () => {
		const workspaceLayout = new WorkspaceLayout({
			api: {
				listWorkspaces: () => Promise.reject(new Error("unreachable")),
				findLayout: async () => null,
				saveLayout: async () => {},
				...NO_WORKSPACE_LAYOUT_OPERATIONS,
			},
			layouts: [DEFAULT],
			reportError: () => {},
		});

		workspaceLayout.start({ workspace: null, workspaceLayout: null });
		await settled();

		expect(workspaceLayout.getSnapshot()).toEqual({ kind: "failed" });
	});

	test("hands out the same state until it changes", async () => {
		const { workspaceLayout } = await shownLayout(
			{ workspaces: [ACCOUNTS], layouts: {} },
			null,
		);

		const shown = workspaceLayout.getSnapshot();

		expect(workspaceLayout.getSnapshot()).toBe(shown);
	});

	test("reports each change of its state", async () => {
		const reported: string[] = [];
		const { api } = instanceApi({ workspaces: [ACCOUNTS], layouts: {} });
		const workspaceLayout = new WorkspaceLayout({
			api,
			layouts: [DEFAULT],
			reportError: () => {},
		});
		workspaceLayout.subscribe(() =>
			reported.push(workspaceLayout.getSnapshot().kind),
		);

		workspaceLayout.start({ workspace: null, workspaceLayout: null });
		await settled();

		expect(reported.at(-1)).toBe("shown");
	});

	test("reports no change once stopped, even of a load still in flight", async () => {
		const workspaces = pending<readonly Workspace[]>();
		const reported: string[] = [];
		const workspaceLayout = new WorkspaceLayout({
			api: {
				listWorkspaces: () => workspaces.promise,
				findLayout: async () => null,
				saveLayout: async () => {},
				...NO_WORKSPACE_LAYOUT_OPERATIONS,
			},
			layouts: [DEFAULT],
			reportError: () => {},
		});
		workspaceLayout.subscribe(() =>
			reported.push(workspaceLayout.getSnapshot().kind),
		);
		const stop = workspaceLayout.start({
			workspace: null,
			workspaceLayout: null,
		});

		stop();
		workspaces.resolve([ACCOUNTS]);
		await settled();

		expect(reported).toEqual([]);
	});

	test("ignores the load of a stopped start once it starts again", async () => {
		const stoppedLoad = pending<readonly Workspace[]>();
		const restartedLoad = pending<readonly Workspace[]>();
		const loads = [stoppedLoad, restartedLoad];
		const reported: string[] = [];
		const workspaceLayout = new WorkspaceLayout({
			api: {
				listWorkspaces: () =>
					loads.shift()?.promise ??
					Promise.reject(new Error("no further load")),
				findLayout: async () => null,
				saveLayout: async () => {},
				...NO_WORKSPACE_LAYOUT_OPERATIONS,
			},
			layouts: [DEFAULT],
			reportError: () => {},
		});
		workspaceLayout.subscribe(() =>
			reported.push(workspaceLayout.getSnapshot().kind),
		);
		const stop = workspaceLayout.start({
			workspace: null,
			workspaceLayout: null,
		});
		stop();
		workspaceLayout.start({ workspace: null, workspaceLayout: null });

		stoppedLoad.reject(new Error("the stopped load failed"));
		restartedLoad.resolve([ACCOUNTS]);
		await settled();

		expect(reported).toEqual(["loading", "shown"]);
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
				layout: { layoutPlugin: "acme/board-layout", regions: MOVED_REGIONS },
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
				layout: {
					layoutPlugin: "workbench/default-layout",
					regions: MOVED_REGIONS,
				},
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

		expect([workspaceLayout.getSnapshot(), saved]).toMatchObject([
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

		expect(workspaceLayout.getSnapshot()).toMatchObject({ isSaveFailed: true });
	});

	test("says nothing of a failed save in a workspace the user switched away from", async () => {
		const { workspaceLayout } = await shownLayout(
			{ workspaces: [ACCOUNTS, TRAVEL], layouts: {}, isSaveRefused: true },
			ACCOUNTS.id,
		);
		workspaceLayout.save(MOVED_REGIONS);
		await settled();

		workspaceLayout.switchWorkspace(TRAVEL.id);
		await settled();

		expect(workspaceLayout.getSnapshot()).toMatchObject({
			workspace: TRAVEL.id,
			isSaveFailed: false,
		});
	});

	test("says nothing of a save that fails after the user switched to another workspace", async () => {
		const save = pending<void>();
		const workspaceLayout = new WorkspaceLayout({
			api: {
				listWorkspaces: async () => [ACCOUNTS, TRAVEL],
				findLayout: async () => null,
				saveLayout: () => save.promise,
				...NO_WORKSPACE_LAYOUT_OPERATIONS,
			},
			layouts: [DEFAULT],
			reportError: () => {},
		});
		workspaceLayout.start({ workspace: ACCOUNTS.id, workspaceLayout: null });
		await settled();
		workspaceLayout.save(MOVED_REGIONS);
		workspaceLayout.switchWorkspace(TRAVEL.id);
		await settled();

		save.reject(new Error("the instance refused the layout"));
		await settled();

		expect(workspaceLayout.getSnapshot()).toMatchObject({
			workspace: TRAVEL.id,
			isSaveFailed: false,
		});
	});
});

describe("the workspace layouts of the shown workspace", () => {
	test("lists the workspace layouts published in the shown workspace", async () => {
		const { workspaceLayout } = await shownLayout(
			{
				workspaces: [ACCOUNTS, TRAVEL],
				layouts: {},
				workspaceLayouts: { [ACCOUNTS.id]: [REVIEW] },
			},
			TRAVEL.id,
		);

		workspaceLayout.switchWorkspace(ACCOUNTS.id);
		await settled();

		expect(workspaceLayout.getSnapshot()).toMatchObject({
			workspace: ACCOUNTS.id,
			workspaceLayouts: [REVIEW_SUMMARY],
		});
	});

	test("opens the workspace layout the address names instead of the layout of the user", async () => {
		const { workspaceLayout } = await shownAddress(
			{
				workspaces: [ACCOUNTS, TRAVEL],
				layouts: {
					[TRAVEL.id]: {
						layoutPlugin: "workbench/default-layout",
						regions: {},
					},
				},
				workspaceLayouts: { [TRAVEL.id]: [REVIEW] },
			},
			{ workspace: TRAVEL.id, workspaceLayout: REVIEW.id },
		);

		expect(workspaceLayout.getSnapshot()).toMatchObject({
			kind: "shown",
			workspace: TRAVEL.id,
			layout: BOARD,
			saved: REVIEW.regions,
			opened: REVIEW_SUMMARY,
			isWorkspaceLayoutMissing: false,
		});
	});

	test("saves no change to an opened workspace layout before the user adopts it", async () => {
		const { workspaceLayout, saved } = await shownAddress(
			{
				workspaces: [ACCOUNTS],
				layouts: {},
				workspaceLayouts: { [ACCOUNTS.id]: [REVIEW] },
			},
			{ workspace: ACCOUNTS.id, workspaceLayout: REVIEW.id },
		);

		workspaceLayout.save(MOVED_REGIONS);
		await settled();

		expect(saved).toEqual([]);
	});

	test("adopts the opened workspace layout as a copy and then saves the changes made to it", async () => {
		const { workspaceLayout, saved, adopted } = await shownAddress(
			{
				workspaces: [ACCOUNTS],
				layouts: {},
				workspaceLayouts: { [ACCOUNTS.id]: [REVIEW] },
			},
			{ workspace: ACCOUNTS.id, workspaceLayout: REVIEW.id },
		);
		workspaceLayout.save(MOVED_REGIONS);

		workspaceLayout.adopt();
		await settled();

		expect([adopted, saved, workspaceLayout.getSnapshot()]).toMatchObject([
			[{ workspace: ACCOUNTS.id, workspaceLayout: REVIEW.id }],
			[
				{
					workspace: ACCOUNTS.id,
					layout: { layoutPlugin: "acme/board-layout", regions: MOVED_REGIONS },
				},
			],
			{ opened: null },
		]);
	});

	test("adopts the opened workspace layout without saving it again when the user changed nothing", async () => {
		const { workspaceLayout, saved, adopted } = await shownAddress(
			{
				workspaces: [ACCOUNTS],
				layouts: {},
				workspaceLayouts: { [ACCOUNTS.id]: [REVIEW] },
			},
			{ workspace: ACCOUNTS.id, workspaceLayout: REVIEW.id },
		);

		workspaceLayout.adopt();
		await settled();

		expect([adopted, saved]).toEqual([
			[{ workspace: ACCOUNTS.id, workspaceLayout: REVIEW.id }],
			[],
		]);
	});

	test("adopts once while an adoption is in flight, however often the user asks", async () => {
		const adoption = pending<void>();
		const adopted: WorkspaceLayoutKey[] = [];
		const { api } = instanceApi({
			workspaces: [ACCOUNTS],
			layouts: {},
			workspaceLayouts: { [ACCOUNTS.id]: [REVIEW] },
		});
		const workspaceLayout = new WorkspaceLayout({
			api: {
				...api,
				adoptWorkspaceLayout: (key) => {
					adopted.push(key);
					return adoption.promise;
				},
			},
			layouts: [DEFAULT, BOARD],
			reportError: () => {},
		});
		workspaceLayout.start({
			workspace: ACCOUNTS.id,
			workspaceLayout: REVIEW.id,
		});
		await settled();

		workspaceLayout.adopt();
		workspaceLayout.adopt();
		await settled();

		expect(adopted).toEqual([
			{ workspace: ACCOUNTS.id, workspaceLayout: REVIEW.id },
		]);
	});

	test("adopts again when the user asks after an adoption failed", async () => {
		const adopted: WorkspaceLayoutKey[] = [];
		const { api } = instanceApi({
			workspaces: [ACCOUNTS],
			layouts: {},
			workspaceLayouts: { [ACCOUNTS.id]: [REVIEW] },
		});
		const workspaceLayout = new WorkspaceLayout({
			api: {
				...api,
				adoptWorkspaceLayout: (key) => {
					adopted.push(key);
					return adopted.length === 1
						? Promise.reject(new Error("unreachable"))
						: Promise.resolve();
				},
			},
			layouts: [DEFAULT, BOARD],
			reportError: () => {},
		});
		workspaceLayout.start({
			workspace: ACCOUNTS.id,
			workspaceLayout: REVIEW.id,
		});
		await settled();
		workspaceLayout.adopt();
		await settled();

		workspaceLayout.adopt();
		await settled();

		expect([adopted.length, workspaceLayout.getSnapshot()]).toMatchObject([
			2,
			{ opened: null },
		]);
	});

	test("says nothing of an adoption that fails after the user switched to another workspace", async () => {
		const adoption = pending<void>();
		const { api } = instanceApi({
			workspaces: [ACCOUNTS, TRAVEL],
			layouts: {},
			workspaceLayouts: { [ACCOUNTS.id]: [REVIEW] },
		});
		const workspaceLayout = new WorkspaceLayout({
			api: { ...api, adoptWorkspaceLayout: () => adoption.promise },
			layouts: [DEFAULT, BOARD],
			reportError: () => {},
		});
		workspaceLayout.start({
			workspace: ACCOUNTS.id,
			workspaceLayout: REVIEW.id,
		});
		await settled();
		workspaceLayout.adopt();
		workspaceLayout.switchWorkspace(TRAVEL.id);
		await settled();

		adoption.reject(new Error("unreachable"));
		await settled();

		expect(workspaceLayout.getSnapshot()).toMatchObject({
			workspace: TRAVEL.id,
			isSaveFailed: false,
		});
	});

	test("shows the layout of the user and says so when the workspace layout of the address cannot be opened", async () => {
		const { workspaceLayout } = await shownAddress(
			{
				workspaces: [ACCOUNTS, TRAVEL],
				layouts: { [ACCOUNTS.id]: BOARD_IN_SIDEBAR },
			},
			{ workspace: ACCOUNTS.id, workspaceLayout: REVIEW.id },
		);

		expect(workspaceLayout.getSnapshot()).toMatchObject({
			kind: "shown",
			workspace: ACCOUNTS.id,
			saved: BOARD_IN_SIDEBAR.regions,
			opened: null,
			isWorkspaceLayoutMissing: true,
		});
	});

	test("shows the first workspace of the user when the address names a workspace the user is no member of", async () => {
		const { workspaceLayout } = await shownAddress(
			{ workspaces: [ACCOUNTS], layouts: {} },
			{
				workspace: "00000000-0000-4000-8000-000000000000",
				workspaceLayout: REVIEW.id,
			},
		);

		expect(workspaceLayout.getSnapshot()).toMatchObject({
			workspace: ACCOUNTS.id,
			opened: null,
			isWorkspaceLayoutMissing: true,
		});
	});

	test("shows the first workspace and reports the workspace layout missing without asking the instance when the address workspace is not a UUID", async () => {
		let asked = 0;
		const { api } = instanceApi({ workspaces: [ACCOUNTS], layouts: {} });
		const workspaceLayout = new WorkspaceLayout({
			api: {
				...api,
				findWorkspaceLayout: async (key) => {
					asked += 1;
					return api.findWorkspaceLayout(key);
				},
			},
			layouts: [DEFAULT, BOARD],
			reportError: () => {},
		});

		workspaceLayout.start({
			workspace: "not-a-uuid",
			workspaceLayout: REVIEW.id,
		});
		await settled();

		expect([asked, workspaceLayout.getSnapshot()]).toMatchObject([
			0,
			{
				workspace: ACCOUNTS.id,
				opened: null,
				isWorkspaceLayoutMissing: true,
			},
		]);
	});

	test("forgets the opened workspace layout on a switch of the workspace", async () => {
		const { workspaceLayout } = await shownAddress(
			{
				workspaces: [ACCOUNTS, TRAVEL],
				layouts: {},
				workspaceLayouts: { [ACCOUNTS.id]: [REVIEW] },
			},
			{ workspace: ACCOUNTS.id, workspaceLayout: REVIEW.id },
		);

		workspaceLayout.switchWorkspace(TRAVEL.id);
		await settled();

		expect(workspaceLayout.getSnapshot()).toMatchObject({
			workspace: TRAVEL.id,
			opened: null,
			isWorkspaceLayoutMissing: false,
		});
	});

	test("publishes the arrangement shown under a name and lists it first", async () => {
		const { workspaceLayout, published } = await shownLayout(
			{
				workspaces: [ACCOUNTS],
				layouts: { [ACCOUNTS.id]: BOARD_IN_SIDEBAR },
				workspaceLayouts: { [ACCOUNTS.id]: [REVIEW] },
			},
			null,
		);
		workspaceLayout.save(MOVED_REGIONS);

		workspaceLayout.publish("Mine");
		await settled();

		expect([published, workspaceLayout.getSnapshot()]).toMatchObject([
			[
				{
					workspace: ACCOUNTS.id,
					name: "Mine",
					layout: { layoutPlugin: "acme/board-layout", regions: MOVED_REGIONS },
				},
			],
			{
				workspaceLayouts: [{ name: "Mine" }, REVIEW_SUMMARY],
				publication: { kind: "published", workspaceLayout: { name: "Mine" } },
			},
		]);
	});

	test("publishes a restored layout the user has not changed", async () => {
		const { workspaceLayout, published } = await shownLayout(
			{ workspaces: [ACCOUNTS], layouts: { [ACCOUNTS.id]: BOARD_IN_SIDEBAR } },
			null,
		);

		workspaceLayout.publish("Mine");
		await settled();

		expect(published).toMatchObject([{ layout: BOARD_IN_SIDEBAR }]);
	});

	test("says when the role of the user lacks the right to publish", async () => {
		const { workspaceLayout } = await shownLayout(
			{
				workspaces: [ACCOUNTS],
				layouts: { [ACCOUNTS.id]: BOARD_IN_SIDEBAR },
				publishing: async () => ({ kind: "forbidden" }),
			},
			null,
		);

		workspaceLayout.publish("Mine");
		await settled();

		expect(workspaceLayout.getSnapshot()).toMatchObject({
			workspaceLayouts: [],
			publication: { kind: "forbidden" },
		});
	});

	test("says when publishing failed", async () => {
		const { workspaceLayout } = await shownLayout(
			{
				workspaces: [ACCOUNTS],
				layouts: { [ACCOUNTS.id]: BOARD_IN_SIDEBAR },
				publishing: () => Promise.reject(new Error("unreachable")),
			},
			null,
		);

		workspaceLayout.publish("Mine");
		await settled();

		expect(workspaceLayout.getSnapshot()).toMatchObject({
			workspaceLayouts: [],
			publication: { kind: "failed" },
		});
	});

	test("keeps a layout published in one workspace out of another the user switched to meanwhile", async () => {
		const publication = pending<WorkspaceLayoutPublication>();
		const { workspaceLayout } = await shownLayout(
			{
				workspaces: [ACCOUNTS, TRAVEL],
				layouts: { [ACCOUNTS.id]: BOARD_IN_SIDEBAR },
				publishing: () => publication.promise,
			},
			ACCOUNTS.id,
		);
		workspaceLayout.publish("Mine");
		workspaceLayout.switchWorkspace(TRAVEL.id);
		await settled();

		publication.resolve({ kind: "published", workspaceLayout: REVIEW_SUMMARY });
		await settled();

		expect(workspaceLayout.getSnapshot()).toMatchObject({
			workspace: TRAVEL.id,
			workspaceLayouts: [],
			publication: null,
		});
	});

	test("ignores a publication from before the user switched away and back, whose list is loaded anew", async () => {
		const publication = pending<WorkspaceLayoutPublication>();
		const { workspaceLayout } = await shownLayout(
			{
				workspaces: [ACCOUNTS, TRAVEL],
				layouts: { [ACCOUNTS.id]: BOARD_IN_SIDEBAR },
				workspaceLayouts: { [ACCOUNTS.id]: [REVIEW] },
				publishing: () => publication.promise,
			},
			ACCOUNTS.id,
		);
		workspaceLayout.publish("Review");
		workspaceLayout.switchWorkspace(TRAVEL.id);
		workspaceLayout.switchWorkspace(ACCOUNTS.id);
		await settled();

		publication.resolve({ kind: "published", workspaceLayout: REVIEW_SUMMARY });
		await settled();

		expect(workspaceLayout.getSnapshot()).toMatchObject({
			workspace: ACCOUNTS.id,
			workspaceLayouts: [REVIEW_SUMMARY],
			publication: null,
		});
	});

	test("offers no publishing before an arrangement shows, and publishes nothing then", async () => {
		const { workspaceLayout, published } = await shownLayout(
			{ workspaces: [ACCOUNTS], layouts: {} },
			null,
		);

		workspaceLayout.publish("Mine");
		await settled();

		expect([
			shown(workspaceLayout.getSnapshot()).canPublish,
			published,
		]).toEqual([false, []]);
	});

	test("offers publishing once the default arrangement shows", async () => {
		const { workspaceLayout } = await shownLayout(
			{ workspaces: [ACCOUNTS], layouts: {} },
			null,
		);

		workspaceLayout.save(MOVED_REGIONS);

		expect(shown(workspaceLayout.getSnapshot()).canPublish).toBe(true);
	});

	test("publishes once while a publication is in flight, however often the user asks", async () => {
		const publication = pending<WorkspaceLayoutPublication>();
		const { workspaceLayout, published } = await shownLayout(
			{
				workspaces: [ACCOUNTS],
				layouts: { [ACCOUNTS.id]: BOARD_IN_SIDEBAR },
				publishing: () => publication.promise,
			},
			null,
		);

		workspaceLayout.publish("Mine");
		workspaceLayout.publish("Mine");
		await settled();

		expect([workspaceLayout.getSnapshot(), published]).toMatchObject([
			{ canPublish: false, publication: { kind: "publishing" } },
			[{ name: "Mine" }],
		]);
	});
});

describe("the defects behind a failure of the workspace layout", () => {
	const DEFECT = new TypeError("the answer of the instance has no workspaces");

	const fails = () => Promise.reject(DEFECT);

	const AT_REVIEW = { workspace: ACCOUNTS.id, workspaceLayout: REVIEW.id };

	const AT_ACCOUNTS = { workspace: ACCOUNTS.id, workspaceLayout: null };

	test.each<[string, Partial<WorkspaceLayoutApi>, Address]>([
		["listing the workspaces", { listWorkspaces: fails }, AT_REVIEW],
		[
			"opening the workspace layout of the address",
			{ findWorkspaceLayout: fails },
			AT_REVIEW,
		],
		["finding the layout of the user", { findLayout: fails }, AT_ACCOUNTS],
		["saving an arrangement", { saveLayout: fails }, AT_REVIEW],
		["adopting a workspace layout", { adoptWorkspaceLayout: fails }, AT_REVIEW],
		["publishing an arrangement", { publishLayout: fails }, AT_REVIEW],
	])("reports the defect that fails %s", async (_step, failing, address) => {
		const reported: unknown[] = [];
		const { api } = instanceApi({
			workspaces: [ACCOUNTS],
			layouts: {},
			workspaceLayouts: { [ACCOUNTS.id]: [REVIEW] },
		});
		const workspaceLayout = new WorkspaceLayout({
			api: { ...api, ...failing },
			layouts: [DEFAULT, BOARD],
			reportError: (error) => reported.push(error),
		});
		workspaceLayout.start(address);
		await settled();
		workspaceLayout.save(MOVED_REGIONS);
		workspaceLayout.adopt();
		await settled();

		workspaceLayout.publish("Mine");
		await settled();

		expect(reported).toEqual([DEFECT]);
	});

	test("reports no defect when the instance refuses to answer", async () => {
		const reported: unknown[] = [];
		const { api } = instanceApi({ workspaces: [ACCOUNTS], layouts: {} });
		const workspaceLayout = new WorkspaceLayout({
			api: {
				...api,
				listWorkspaces: () =>
					Promise.reject(
						new UnexpectedResponseError("/api/workspaces", 503, null),
					),
			},
			layouts: [DEFAULT],
			reportError: (error) => reported.push(error),
		});

		workspaceLayout.start(AT_ACCOUNTS);
		await settled();

		expect([workspaceLayout.getSnapshot(), reported]).toEqual([
			{ kind: "failed" },
			[],
		]);
	});
});

describe("choosing the layout the shell shows", () => {
	test("shows the default layout when no other plugin replaces it", () => {
		expect(chooseLayout([DEFAULT], null)).toEqual({
			layout: DEFAULT,
			replacesDefault: false,
		});
	});

	test("shows the layout of the first active plugin and says that it replaces the default layout", () => {
		expect(chooseLayout([BOARD, DEFAULT], null)).toEqual({
			layout: BOARD,
			replacesDefault: true,
		});
	});

	test("shows the layout the saved layout names while its plugin is active", () => {
		expect(chooseLayout([BOARD, DEFAULT], "workbench/default-layout")).toEqual({
			layout: DEFAULT,
			replacesDefault: false,
		});
	});

	test("shows the layout of the first active plugin when the plugin the saved layout names is not active", () => {
		expect(chooseLayout([BOARD], "workbench/default-layout")).toEqual({
			layout: BOARD,
			replacesDefault: true,
		});
	});

	test("shows no layout when no active plugin has one", () => {
		expect(chooseLayout([], "workbench/default-layout")).toBeNull();
	});
});
