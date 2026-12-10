import type { LayoutPlugin } from "./client-plugins.ts";
import type { SavedRegions } from "./docking/docking-layout.ts";
import { chooseLayout, DEFAULT_LAYOUT_PLUGIN } from "./layout-choice.ts";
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
	readonly findLayout: (workspace: string) => Promise<SavedLayout | null>;
	readonly saveLayout: (
		workspace: string,
		layout: SavedLayout,
	) => Promise<void>;
	readonly listWorkspaceLayouts: (
		workspace: string,
	) => Promise<readonly WorkspaceLayoutSummary[]>;
	readonly findWorkspaceLayout: (
		key: WorkspaceLayoutKey,
	) => Promise<OpenedWorkspaceLayout | null>;
	readonly adoptWorkspaceLayout: (key: WorkspaceLayoutKey) => Promise<void>;
	readonly publishLayout: (
		workspace: string,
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
	readonly workspace: string | null;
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
	readonly onChange: (state: WorkspaceLayoutState) => void;
	/** Receives each failure that is a defect, not a refusal of the instance. */
	readonly reportError: (error: unknown) => void;
};

type Arranged = {
	readonly arrangement: number;
	readonly workspace: string | null;
	readonly preferredPlugin: string | null;
	readonly saved: SavedRegions | null;
	readonly opened: WorkspaceLayoutSummary | null;
};

/** One showing of a workspace; answers that arrive after the next are stale. */
type Showing = { readonly workspace: string | null };

type WorkspaceArrangement = {
	readonly workspace: string;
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
 * change of its state.
 */
export class WorkspaceLayout {
	readonly #api: WorkspaceLayoutApi;
	readonly #layouts: readonly LayoutPlugin[];
	readonly #onChange: (state: WorkspaceLayoutState) => void;
	readonly #reportError: (error: unknown) => void;
	readonly #saving: LayoutSaving<WorkspaceArrangement>;
	#workspaces: readonly Workspace[] = [];
	#workspaceLayouts: readonly WorkspaceLayoutSummary[] = [];
	#showing: Showing | null = null;
	#arranged: Arranged | null = null;
	#adopting: Arranged | null = null;
	#shownRegions: SavedRegions | null = null;
	#isChangedSinceOpened = false;
	#arrangements = 0;
	#isSaveFailed = false;
	#isWorkspaceLayoutMissing = false;
	#publication: Publication | null = null;
	#isFailed = false;
	#isStopped = false;
	#currentStart: object | null = null;

	constructor({ api, layouts, onChange, reportError }: WorkspaceLayoutOptions) {
		this.#api = api;
		this.#layouts = layouts;
		this.#onChange = onChange;
		this.#reportError = reportError;
		this.#saving = new LayoutSaving<WorkspaceArrangement>(
			async ({ workspace, layout }) => {
				try {
					await api.saveLayout(workspace, layout);
				} catch (error) {
					this.#reportSaveFailed(workspace, true);
					throw error;
				}
				this.#reportSaveFailed(workspace, false);
			},
			(error) => reportDefect(error, reportError),
		);
	}

	get state(): WorkspaceLayoutState {
		if (this.#isFailed) return { kind: "failed" };
		const arranged = this.#arranged;
		if (arranged === null) return { kind: "loading" };
		const chosen = chooseLayout(this.#layouts, arranged.preferredPlugin);
		if (chosen === null) return { kind: "no_layout" };
		return {
			kind: "shown",
			arrangement: arranged.arrangement,
			workspaces: this.#workspaces,
			workspace: arranged.workspace,
			layout: chosen.layout,
			replacingPlugin: chosen.replacesDefault ? chosen.layout.plugin : null,
			saved: arranged.saved,
			isSaveFailed: this.#isSaveFailed,
			workspaceLayouts: this.#workspaceLayouts,
			opened: arranged.opened,
			isWorkspaceLayoutMissing: this.#isWorkspaceLayoutMissing,
			publication: this.#publication,
			canPublish:
				arranged.workspace !== null &&
				this.#shownRegions !== null &&
				this.#publication?.kind !== "publishing",
		};
	}

	/**
	 * Opens the workspace layout the address names. Without one, or when the
	 * user cannot open it, shows the workspace the address names, if the user
	 * has it, else the first. Returns the function that stops reporting
	 * changes, also of loads still in flight; a later start ignores the loads
	 * of every earlier one.
	 */
	start({ workspace, workspaceLayout }: Address): () => void {
		this.#isStopped = false;
		const thisStart = {};
		this.#currentStart = thisStart;
		const isCurrent = () => this.#currentStart === thisStart;
		this.#api.listWorkspaces().then(
			(listed) => {
				if (!isCurrent()) return;
				this.#workspaces = listed;
				const chosen =
					(listed.find(({ id }) => id === workspace) ?? listed[0])?.id ?? null;
				if (workspace === null || workspaceLayout === null) {
					this.#show(chosen, null);
					return;
				}
				this.#api.findWorkspaceLayout({ workspace, workspaceLayout }).then(
					(found) => {
						if (!isCurrent()) return;
						this.#isWorkspaceLayoutMissing = found === null;
						this.#show(found === null ? chosen : workspace, found);
					},
					(error: unknown) => {
						reportDefect(error, this.#reportError);
						if (isCurrent()) this.#fail();
					},
				);
			},
			(error: unknown) => {
				reportDefect(error, this.#reportError);
				if (isCurrent()) this.#fail();
			},
		);
		return () => {
			this.#isStopped = true;
		};
	}

	switchWorkspace(workspace: string | null): void {
		this.#isWorkspaceLayoutMissing = false;
		this.#show(workspace, null);
	}

	/** Shows the default layout in its default arrangement. */
	reset(): void {
		if (this.#arranged === null) return;
		this.#arrange(this.#arranged.workspace, DEFAULT_LAYOUT_PLUGIN, null, null);
	}

	/**
	 * Saves an arrangement the user made, unless the user is in no workspace
	 * or has not adopted the opened workspace layout yet.
	 */
	save(regions: SavedRegions): void {
		const shown = this.state;
		if (shown.kind !== "shown" || shown.workspace === null) return;
		const isFirstArrangement = this.#shownRegions === null;
		this.#shownRegions = regions;
		if (isFirstArrangement) this.#report();
		if (shown.opened !== null) {
			this.#isChangedSinceOpened = true;
			return;
		}
		this.#saving.request({
			workspace: shown.workspace,
			layout: { layoutPlugin: shown.layout.plugin, regions },
		});
	}

	/**
	 * Adopts the opened workspace layout as a copy and saves what the user
	 * changed in it since it opened.
	 */
	adopt(): void {
		const arranged = this.#arranged;
		if (
			arranged === null ||
			arranged.workspace === null ||
			arranged.opened === null ||
			this.#adopting === arranged
		)
			return;
		const { workspace, opened } = arranged;
		this.#adopting = arranged;
		this.#api
			.adoptWorkspaceLayout({ workspace, workspaceLayout: opened.id })
			.then(
				() => {
					if (this.#arranged !== arranged) return;
					this.#arranged = { ...arranged, opened: null };
					this.#report();
					const regions = this.#shownRegions;
					if (this.#isChangedSinceOpened && regions !== null)
						this.save(regions);
				},
				(error: unknown) => {
					reportDefect(error, this.#reportError);
					if (this.#adopting === arranged) this.#adopting = null;
					this.#reportSaveFailed(workspace, true);
				},
			);
	}

	/**
	 * Publishes the arrangement shown as a workspace layout under the name,
	 * unless `canPublish` is false: before an arrangement shows, or while a
	 * publication is in flight.
	 */
	publish(name: string): void {
		const shown = this.state;
		const regions = this.#shownRegions;
		if (
			shown.kind !== "shown" ||
			!shown.canPublish ||
			shown.workspace === null ||
			regions === null
		)
			return;
		const showing = this.#showing;
		this.#publication = { kind: "publishing" };
		this.#report();
		this.#api
			.publishLayout(shown.workspace, name, {
				layoutPlugin: shown.layout.plugin,
				regions,
			})
			.then(
				(publication) => this.#reportPublication(showing, publication),
				(error: unknown) => {
					reportDefect(error, this.#reportError);
					this.#reportPublication(showing, { kind: "failed" });
				},
			);
	}

	#show(workspace: string | null, opened: OpenedWorkspaceLayout | null): void {
		const showing = { workspace };
		this.#showing = showing;
		this.#arranged = null;
		this.#isSaveFailed = false;
		this.#publication = null;
		this.#report();
		if (workspace === null) {
			this.#workspaceLayouts = [];
			this.#arrange(null, null, null, null);
			return;
		}
		Promise.all([
			opened === null ? this.#api.findLayout(workspace) : opened,
			this.#api.listWorkspaceLayouts(workspace),
		]).then(
			([layout, workspaceLayouts]) => {
				if (this.#showing !== showing) return;
				this.#workspaceLayouts = workspaceLayouts;
				this.#arrange(
					workspace,
					layout?.layoutPlugin ?? null,
					layout?.regions ?? null,
					opened === null ? null : summaryOf(opened),
				);
			},
			(error: unknown) => {
				reportDefect(error, this.#reportError);
				if (this.#showing === showing) this.#fail();
			},
		);
	}

	#arrange(
		workspace: string | null,
		preferredPlugin: string | null,
		saved: SavedRegions | null,
		opened: WorkspaceLayoutSummary | null,
	): void {
		this.#arrangements += 1;
		this.#arranged = {
			arrangement: this.#arrangements,
			workspace,
			preferredPlugin,
			saved,
			opened,
		};
		this.#shownRegions = saved;
		this.#isChangedSinceOpened = false;
		this.#report();
	}

	#reportPublication(showing: Showing | null, publication: Publication): void {
		if (this.#showing !== showing) return;
		if (publication.kind === "published")
			this.#workspaceLayouts = [
				publication.workspaceLayout,
				...this.#workspaceLayouts,
			];
		this.#publication = publication;
		this.#report();
	}

	#reportSaveFailed(workspace: string, isSaveFailed: boolean): void {
		if (this.#arranged?.workspace !== workspace) return;
		this.#isSaveFailed = isSaveFailed;
		this.#report();
	}

	#report(): void {
		if (!this.#isStopped) this.#onChange(this.state);
	}

	#fail(): void {
		this.#isFailed = true;
		this.#report();
	}
}
