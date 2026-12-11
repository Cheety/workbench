import { isWorkspaceId, type WorkspaceId } from "@workbench/sdk/client";
import type { LayoutPlugin } from "./client-plugins.ts";
import type { SavedRegions } from "./docking/docking-layout.ts";
import { latestRequest } from "./latest-request.ts";
import { LayoutSaving } from "./layout-saving.ts";
import { reportDefect } from "./session.ts";
import type {
	OpenedWorkspaceLayout,
	SavedLayout,
	Workspace,
	WorkspaceLayoutKey,
	WorkspaceLayoutPublication,
	WorkspaceLayoutSummary,
} from "./workspace-api.ts";

export type WorkspaceLayoutApi = {
	readonly listWorkspaces: () => Promise<readonly Workspace[]>;
	readonly findLayout: (workspace: WorkspaceId) => Promise<SavedLayout | null>;
	readonly saveLayout: (
		workspace: WorkspaceId,
		layout: SavedLayout,
	) => Promise<void>;
	readonly listWorkspaceLayouts: (
		workspace: WorkspaceId,
	) => Promise<readonly WorkspaceLayoutSummary[]>;
	readonly findWorkspaceLayout: (
		key: WorkspaceLayoutKey,
	) => Promise<OpenedWorkspaceLayout | null>;
	readonly adoptWorkspaceLayout: (key: WorkspaceLayoutKey) => Promise<void>;
	readonly publishLayout: (
		workspace: WorkspaceId,
		name: string,
		layout: SavedLayout,
	) => Promise<WorkspaceLayoutPublication>;
};

/** What the address of the shell names: a workspace and a workspace layout in it. */
export type Address = {
	readonly workspace: string | null;
	readonly workspaceLayout: string | null;
};

/** The last attempt to publish in the shown workspace: in flight or its outcome. */
export type Publication =
	| { readonly kind: "publishing" }
	| WorkspaceLayoutPublication
	| { readonly kind: "failed" };

/**
 * The layout the shell shows. `arrangement` changes whenever the layout is
 * arranged anew (another workspace, a reset), so the shell builds a fresh
 * docking layout for it; `saved` is the state of each region to restore, or
 * `null` for the default arrangement. `opened` is the workspace layout the
 * address opened and the user has not adopted yet; until then no change is
 * saved.
 */
export type ShownLayout = {
	readonly kind: "shown";
	readonly arrangement: number;
	readonly workspaces: readonly Workspace[];
	readonly workspace: WorkspaceId | null;
	readonly layout: LayoutPlugin;
	readonly replacingPlugin: string | null;
	readonly saved: SavedRegions | null;
	readonly isSaveFailed: boolean;
	readonly workspaceLayouts: readonly WorkspaceLayoutSummary[];
	readonly opened: WorkspaceLayoutSummary | null;
	readonly isWorkspaceLayoutMissing: boolean;
	readonly publication: Publication | null;
	readonly canPublish: boolean;
};

export type WorkspaceLayoutState =
	| { readonly kind: "loading" }
	| { readonly kind: "no_layout" }
	| { readonly kind: "failed" }
	| ShownLayout;

export type WorkspaceLayoutOptions = {
	readonly api: WorkspaceLayoutApi;
	readonly layouts: readonly LayoutPlugin[];
	/** Receives each failure that is a defect, not a refusal of the instance. */
	readonly reportError: (error: unknown) => void;
};

/**
 * What the address opened in the shown workspace: nothing, a workspace layout
 * that could not be opened, or one the user has not adopted yet.
 */
type Opening =
	| { readonly kind: "none" }
	| { readonly kind: "missing" }
	| {
			readonly kind: "opened";
			readonly summary: WorkspaceLayoutSummary;
			readonly isChanged: boolean;
			readonly isAdopting: boolean;
	  };

const NOTHING_OPENED: Opening = { kind: "none" };

/**
 * What became of the workspace layout the address names: it names none, the
 * user cannot open it, or it was found.
 */
type Found =
	| { readonly kind: "none" }
	| { readonly kind: "missing" }
	| { readonly kind: "opened"; readonly layout: OpenedWorkspaceLayout };

function openingOf(found: Found): Opening {
	switch (found.kind) {
		case "none":
		case "missing":
			return { kind: found.kind };
		case "opened":
			return {
				kind: "opened",
				summary: summaryOf(found.layout),
				isChanged: false,
				isAdopting: false,
			};
	}
}

type Progress = {
	readonly workspaces: readonly Workspace[];
	/** Counts the showings of a workspace; answers to an earlier one are stale. */
	readonly showing: number;
	readonly arrangements: number;
};

type Loading = Progress & { readonly kind: "loading" };

/** `regions` is the arrangement on screen, null until the layout reports one. */
type Arranged = Progress & {
	readonly kind: "arranged";
	readonly workspace: WorkspaceId | null;
	readonly preferredPlugin: string | null;
	readonly saved: SavedRegions | null;
	readonly regions: SavedRegions | null;
	readonly workspaceLayouts: readonly WorkspaceLayoutSummary[];
	readonly opening: Opening;
	readonly isSaveFailed: boolean;
	readonly publication: Publication | null;
};

type LayoutState = Loading | Arranged | { readonly kind: "failed" };

const INITIAL_STATE: LayoutState = {
	kind: "loading",
	workspaces: [],
	showing: 0,
	arrangements: 0,
};

type LayoutEvent =
	| { readonly kind: "startFailed" }
	| {
			readonly kind: "workspaceChosen";
			readonly workspaces: readonly Workspace[];
	  }
	| {
			readonly kind: "layoutLoaded";
			readonly showing: number;
			readonly workspace: WorkspaceId | null;
			readonly layout: SavedLayout | null;
			readonly workspaceLayouts: readonly WorkspaceLayoutSummary[];
			readonly opening: Opening;
	  }
	| { readonly kind: "loadFailed"; readonly showing: number }
	| { readonly kind: "regionsArranged"; readonly regions: SavedRegions }
	| { readonly kind: "layoutReset" }
	| { readonly kind: "layoutSaved"; readonly workspace: WorkspaceId }
	| { readonly kind: "saveFailed"; readonly workspace: WorkspaceId }
	| { readonly kind: "adoptionRequested" }
	| { readonly kind: "layoutAdopted"; readonly showing: number }
	| { readonly kind: "adoptionFailed"; readonly showing: number }
	| { readonly kind: "publicationRequested" }
	| {
			readonly kind: "publicationSettled";
			readonly showing: number;
			readonly publication: Exclude<
				Publication,
				{ readonly kind: "publishing" }
			>;
	  };

/** Whether the event answers a showing or a workspace the user has left. */
function isStale(state: Loading | Arranged, event: LayoutEvent): boolean {
	switch (event.kind) {
		case "layoutLoaded":
		case "loadFailed":
		case "layoutAdopted":
		case "adoptionFailed":
		case "publicationSettled":
			return event.showing !== state.showing;
		case "layoutSaved":
		case "saveFailed":
			return state.kind !== "arranged" || state.workspace !== event.workspace;
		case "startFailed":
		case "workspaceChosen":
		case "regionsArranged":
		case "layoutReset":
		case "adoptionRequested":
		case "publicationRequested":
			return false;
	}
}

function reduce(state: LayoutState, event: LayoutEvent): LayoutState {
	if (state.kind === "failed" || isStale(state, event)) return state;
	switch (event.kind) {
		case "startFailed":
		case "loadFailed":
			return { kind: "failed" };
		case "workspaceChosen":
			return {
				kind: "loading",
				workspaces: event.workspaces,
				showing: state.showing + 1,
				arrangements: state.arrangements,
			};
		case "layoutLoaded":
			return {
				kind: "arranged",
				workspaces: state.workspaces,
				showing: state.showing,
				arrangements: state.arrangements + 1,
				workspace: event.workspace,
				preferredPlugin: event.layout?.layoutPlugin ?? null,
				saved: event.layout?.regions ?? null,
				regions: event.layout?.regions ?? null,
				workspaceLayouts: event.workspaceLayouts,
				opening: event.opening,
				isSaveFailed: false,
				publication: null,
			};
		case "regionsArranged":
		case "layoutReset":
		case "layoutSaved":
		case "saveFailed":
		case "adoptionRequested":
		case "layoutAdopted":
		case "adoptionFailed":
		case "publicationRequested":
		case "publicationSettled":
			return state.kind === "arranged" ? rearrange(state, event) : state;
	}
}

type ArrangedEvent = Exclude<
	LayoutEvent,
	{
		readonly kind:
			| "startFailed"
			| "loadFailed"
			| "workspaceChosen"
			| "layoutLoaded";
	}
>;

function rearrange(state: Arranged, event: ArrangedEvent): Arranged {
	const { opening } = state;
	switch (event.kind) {
		case "regionsArranged":
			return {
				...state,
				regions: event.regions,
				opening:
					opening.kind === "opened" ? { ...opening, isChanged: true } : opening,
			};
		case "layoutReset":
			return {
				...state,
				arrangements: state.arrangements + 1,
				preferredPlugin: DEFAULT_LAYOUT_PLUGIN,
				saved: null,
				regions: null,
				opening: opening.kind === "opened" ? NOTHING_OPENED : opening,
			};
		case "layoutSaved":
			return state.isSaveFailed ? { ...state, isSaveFailed: false } : state;
		case "saveFailed":
			return state.isSaveFailed ? state : { ...state, isSaveFailed: true };
		case "adoptionRequested":
			return opening.kind === "opened"
				? { ...state, opening: { ...opening, isAdopting: true } }
				: state;
		case "layoutAdopted":
			return opening.kind === "opened"
				? { ...state, opening: NOTHING_OPENED }
				: state;
		case "adoptionFailed":
			return {
				...state,
				isSaveFailed: true,
				opening:
					opening.kind === "opened"
						? { ...opening, isAdopting: false }
						: opening,
			};
		case "publicationRequested":
			return { ...state, publication: { kind: "publishing" } };
		case "publicationSettled":
			return {
				...state,
				publication: event.publication,
				workspaceLayouts:
					event.publication.kind === "published"
						? [event.publication.workspaceLayout, ...state.workspaceLayouts]
						: state.workspaceLayouts,
			};
	}
}

const DEFAULT_LAYOUT_PLUGIN = "workbench/default-layout";

type ChosenLayout = {
	readonly layout: LayoutPlugin;
	readonly replacesDefault: boolean;
};

export function chooseLayout(
	layouts: readonly LayoutPlugin[],
	preferredPlugin: string | null,
): ChosenLayout | null {
	const layout =
		layouts.find(({ plugin }) => plugin === preferredPlugin) ?? layouts[0];
	if (layout === undefined) return null;
	return {
		layout,
		replacesDefault: layout.plugin !== DEFAULT_LAYOUT_PLUGIN,
	};
}

function shownStateOf(
	state: LayoutState,
	layouts: readonly LayoutPlugin[],
): WorkspaceLayoutState {
	if (state.kind !== "arranged") return { kind: state.kind };
	const chosen = chooseLayout(layouts, state.preferredPlugin);
	if (chosen === null) return { kind: "no_layout" };
	const { opening } = state;
	return {
		kind: "shown",
		arrangement: state.arrangements,
		workspaces: state.workspaces,
		workspace: state.workspace,
		layout: chosen.layout,
		replacingPlugin: chosen.replacesDefault ? chosen.layout.plugin : null,
		saved: state.saved,
		isSaveFailed: state.isSaveFailed,
		workspaceLayouts: state.workspaceLayouts,
		opened: opening.kind === "opened" ? opening.summary : null,
		isWorkspaceLayoutMissing: opening.kind === "missing",
		publication: state.publication,
		canPublish:
			state.workspace !== null &&
			state.regions !== null &&
			state.publication?.kind !== "publishing",
	};
}

/** What the user arranged in the opened workspace layout, null if nothing. */
function changedSinceOpened(state: LayoutState): SavedRegions | null {
	return state.kind === "arranged" &&
		state.opening.kind === "opened" &&
		state.opening.isChanged
		? state.regions
		: null;
}

type WorkspaceArrangement = {
	readonly workspace: WorkspaceId;
	readonly layout: SavedLayout;
};

function summaryOf({
	id,
	name,
	layoutPlugin,
	publishedAt,
}: OpenedWorkspaceLayout): WorkspaceLayoutSummary {
	return { id, name, layoutPlugin, publishedAt };
}

/**
 * Which workspace the shell shows and in which layout: it lists the
 * workspaces of the user, finds the layout the user saved for the chosen one
 * or opens the workspace layout the address names, saves each arrangement the
 * user makes there, resets it to the default layout, adopts an opened
 * workspace layout and publishes the arrangement shown. It reports each
 * change of its state to those who subscribed, and is read by React through
 * `useSyncExternalStore(subscribe, getSnapshot)`.
 */
export class WorkspaceLayout {
	readonly #api: WorkspaceLayoutApi;
	readonly #layouts: readonly LayoutPlugin[];
	readonly #reportError: (error: unknown) => void;
	readonly #saving: LayoutSaving<WorkspaceArrangement>;
	readonly #starts = latestRequest();
	readonly #subscribers = new Set<{ readonly onChange: () => void }>();
	#state = INITIAL_STATE;
	#snapshot: WorkspaceLayoutState;
	#isStopped = false;

	constructor({ api, layouts, reportError }: WorkspaceLayoutOptions) {
		this.#api = api;
		this.#layouts = layouts;
		this.#reportError = reportError;
		this.#snapshot = shownStateOf(INITIAL_STATE, layouts);
		this.#saving = new LayoutSaving<WorkspaceArrangement>(
			async ({ workspace, layout }) => {
				try {
					await api.saveLayout(workspace, layout);
				} catch (error) {
					this.#dispatch({ kind: "saveFailed", workspace });
					throw error;
				}
				this.#dispatch({ kind: "layoutSaved", workspace });
			},
			(error) => reportDefect(error, reportError),
		);
	}

	/** Calls `onChange` after each change of the state, until the returned function is called. */
	readonly subscribe = (onChange: () => void): (() => void) => {
		const subscriber = { onChange };
		this.#subscribers.add(subscriber);
		return () => {
			this.#subscribers.delete(subscriber);
		};
	};

	/** The state shown: the same object until it changes. */
	readonly getSnapshot = (): WorkspaceLayoutState => this.#snapshot;

	/**
	 * Opens the workspace layout the address names. Without one, or when the
	 * user cannot open it, shows the workspace the address names, if the user
	 * has it, else the first. Returns the function that stops reporting
	 * changes, also of loads still in flight; a later start ignores the loads
	 * of every earlier one.
	 */
	start({ workspace, workspaceLayout }: Address): () => void {
		this.#isStopped = false;
		const isCurrent = this.#starts.start();
		const failStart = (error: unknown) => {
			reportDefect(error, this.#reportError);
			if (isCurrent()) this.#dispatch({ kind: "startFailed" });
		};
		this.#api.listWorkspaces().then((workspaces) => {
			if (!isCurrent()) return;
			const chosen =
				(workspaces.find(({ id }) => id === workspace) ?? workspaces[0])?.id ??
				null;
			if (workspace === null || workspaceLayout === null) {
				this.#show(workspaces, chosen, { kind: "none" });
				return;
			}
			if (!isWorkspaceId(workspace)) {
				this.#show(workspaces, chosen, { kind: "missing" });
				return;
			}
			this.#api
				.findWorkspaceLayout({ workspace, workspaceLayout })
				.then((found) => {
					if (!isCurrent()) return;
					if (found === null)
						this.#show(workspaces, chosen, { kind: "missing" });
					else
						this.#show(workspaces, workspace, {
							kind: "opened",
							layout: found,
						});
				}, failStart);
		}, failStart);
		return () => {
			this.#isStopped = true;
		};
	}

	switchWorkspace(workspace: WorkspaceId | null): void {
		if (this.#state.kind === "failed") return;
		this.#show(this.#state.workspaces, workspace, { kind: "none" });
	}

	/** Shows the default layout in its default arrangement. */
	reset(): void {
		this.#dispatch({ kind: "layoutReset" });
	}

	/**
	 * Saves an arrangement the user made, unless the user is in no workspace
	 * or has not adopted the opened workspace layout yet.
	 */
	save(regions: SavedRegions): void {
		const shown = this.#snapshot;
		if (shown.kind !== "shown" || shown.workspace === null) return;
		this.#dispatch({ kind: "regionsArranged", regions });
		if (shown.opened !== null) return;
		this.#saving.request({
			workspace: shown.workspace,
			layout: { layoutPlugin: shown.layout.plugin, regions },
		});
	}

	/**
	 * Adopts the opened workspace layout as a copy and saves what the user
	 * changed in it since it opened. Does nothing while an adoption is in
	 * flight.
	 */
	adopt(): void {
		const state = this.#state;
		if (
			state.kind !== "arranged" ||
			state.workspace === null ||
			state.opening.kind !== "opened" ||
			state.opening.isAdopting
		)
			return;
		const { showing, workspace, opening } = state;
		this.#dispatch({ kind: "adoptionRequested" });
		this.#api
			.adoptWorkspaceLayout({ workspace, workspaceLayout: opening.summary.id })
			.then(
				() => {
					const adopting = this.#state;
					const adopted = this.#dispatch({ kind: "layoutAdopted", showing });
					if (adopted === adopting) return;
					const changed = changedSinceOpened(adopting);
					if (changed !== null) this.save(changed);
				},
				(error: unknown) => {
					reportDefect(error, this.#reportError);
					this.#dispatch({ kind: "adoptionFailed", showing });
				},
			);
	}

	/**
	 * Publishes the arrangement shown as a workspace layout under the name,
	 * unless `canPublish` is false: before an arrangement shows, or while a
	 * publication is in flight.
	 */
	publish(name: string): void {
		const shown = this.#snapshot;
		const state = this.#state;
		if (
			shown.kind !== "shown" ||
			!shown.canPublish ||
			shown.workspace === null ||
			state.kind !== "arranged" ||
			state.regions === null
		)
			return;
		const { showing, regions } = state;
		this.#dispatch({ kind: "publicationRequested" });
		this.#api
			.publishLayout(shown.workspace, name, {
				layoutPlugin: shown.layout.plugin,
				regions,
			})
			.then(
				(publication) => {
					this.#dispatch({ kind: "publicationSettled", showing, publication });
				},
				(error: unknown) => {
					reportDefect(error, this.#reportError);
					this.#dispatch({
						kind: "publicationSettled",
						showing,
						publication: { kind: "failed" },
					});
				},
			);
	}

	/**
	 * Shows the workspace in the workspace layout found, else in the layout
	 * the user saved for it.
	 */
	#show(
		workspaces: readonly Workspace[],
		workspace: WorkspaceId | null,
		found: Found,
	): void {
		const state = this.#dispatch({ kind: "workspaceChosen", workspaces });
		if (state.kind === "failed") return;
		const { showing } = state;
		const opening = openingOf(found);
		if (workspace === null) {
			this.#dispatch({
				kind: "layoutLoaded",
				showing,
				workspace,
				layout: null,
				workspaceLayouts: [],
				opening,
			});
			return;
		}
		Promise.all([
			found.kind === "opened" ? found.layout : this.#api.findLayout(workspace),
			this.#api.listWorkspaceLayouts(workspace),
		]).then(
			([layout, workspaceLayouts]) => {
				this.#dispatch({
					kind: "layoutLoaded",
					showing,
					workspace,
					layout,
					workspaceLayouts,
					opening,
				});
			},
			(error: unknown) => {
				reportDefect(error, this.#reportError);
				this.#dispatch({ kind: "loadFailed", showing });
			},
		);
	}

	#dispatch(event: LayoutEvent): LayoutState {
		const before = this.#state;
		this.#state = reduce(before, event);
		if (this.#state === before) return before;
		this.#snapshot = shownStateOf(this.#state, this.#layouts);
		if (!this.#isStopped)
			for (const { onChange } of [...this.#subscribers]) onChange();
		return this.#state;
	}
}
