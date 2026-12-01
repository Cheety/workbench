import type { LayoutPlugin } from "./client-plugins.ts";
import type {
	ArrangedRegions,
	SavedRegions,
} from "./docking/docking-layout.ts";
import { chooseLayout, DEFAULT_LAYOUT_PLUGIN } from "./layout-choice.ts";
import { LayoutSaving } from "./layout-saving.ts";
import type { SavedLayout, Workspace } from "./workspace-api.ts";

export type WorkspaceLayoutApi = {
	readonly listWorkspaces: () => Promise<readonly Workspace[]>;
	readonly findLayout: (workspace: string) => Promise<SavedLayout | null>;
	readonly saveLayout: (
		workspace: string,
		layout: SavedLayout,
	) => Promise<void>;
};

/**
 * The layout the shell shows. `arrangement` changes whenever the layout is
 * arranged anew (another workspace, a reset), so the shell builds a fresh
 * docking layout for it; `saved` is the state of each region to restore, or
 * `null` for the default arrangement.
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
};

type Arranged = {
	readonly arrangement: number;
	readonly workspace: string | null;
	readonly preferredPlugin: string | null;
	readonly saved: SavedRegions | null;
};

type WorkspaceArrangement = {
	readonly workspace: string;
	readonly layout: SavedLayout;
};

/**
 * Which workspace the shell shows and in which layout: it lists the
 * workspaces of the user, finds the layout the user saved for the chosen one,
 * saves each arrangement the user makes there and resets it to the default
 * layout. It reports each change of its state.
 */
export class WorkspaceLayout {
	readonly #api: WorkspaceLayoutApi;
	readonly #layouts: readonly LayoutPlugin[];
	readonly #onChange: (state: WorkspaceLayoutState) => void;
	readonly #saving: LayoutSaving<WorkspaceArrangement>;
	#workspaces: readonly Workspace[] = [];
	#requested: string | null = null;
	#arranged: Arranged | null = null;
	#arrangements = 0;
	#isSaveFailed = false;
	#isFailed = false;

	constructor({ api, layouts, onChange }: WorkspaceLayoutOptions) {
		this.#api = api;
		this.#layouts = layouts;
		this.#onChange = onChange;
		this.#saving = new LayoutSaving<WorkspaceArrangement>(
			async ({ workspace, layout }) => {
				await api.saveLayout(workspace, layout);
				this.#reportSaveFailed(false);
			},
			() => this.#reportSaveFailed(true),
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
		};
	}

	/** Shows the workspace the address names, if the user has it, else the first. */
	start(inAddress: string | null): void {
		this.#api.listWorkspaces().then(
			(listed) => {
				this.#workspaces = listed;
				this.switchWorkspace(
					(listed.find(({ id }) => id === inAddress) ?? listed[0])?.id ?? null,
				);
			},
			() => this.#fail(),
		);
	}

	switchWorkspace(workspace: string | null): void {
		this.#requested = workspace;
		this.#arranged = null;
		this.#onChange(this.state);
		if (workspace === null) {
			this.#arrange(null, null, null);
			return;
		}
		this.#api.findLayout(workspace).then(
			(saved) => {
				if (this.#requested !== workspace) return;
				this.#arrange(
					workspace,
					saved?.layoutPlugin ?? null,
					saved?.regions ?? null,
				);
			},
			() => this.#fail(),
		);
	}

	/** Shows the default layout in its default arrangement. */
	reset(): void {
		if (this.#arranged === null) return;
		this.#arrange(this.#arranged.workspace, DEFAULT_LAYOUT_PLUGIN, null);
	}

	/** Saves an arrangement the user made, unless the user is in no workspace. */
	save(regions: ArrangedRegions): void {
		const shown = this.state;
		if (shown.kind !== "shown" || shown.workspace === null) return;
		this.#saving.request({
			workspace: shown.workspace,
			layout: { layoutPlugin: shown.layout.plugin, regions },
		});
	}

	#arrange(
		workspace: string | null,
		preferredPlugin: string | null,
		saved: SavedRegions | null,
	): void {
		this.#arrangements += 1;
		this.#arranged = {
			arrangement: this.#arrangements,
			workspace,
			preferredPlugin,
			saved,
		};
		this.#onChange(this.state);
	}

	#reportSaveFailed(isSaveFailed: boolean): void {
		this.#isSaveFailed = isSaveFailed;
		this.#onChange(this.state);
	}

	#fail(): void {
		this.#isFailed = true;
		this.#onChange(this.state);
	}
}
