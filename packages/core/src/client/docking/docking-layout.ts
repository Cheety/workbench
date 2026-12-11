import {
	type Locale,
	REGIONS,
	type Region,
	type ShellView,
} from "@workbench/sdk/client";
import { THEME_ATTRIBUTE } from "@workbench/ui/themes";
import {
	type AddPanelPositionOptions,
	type DockviewApi,
	type DockviewDidDropEvent,
	type DockviewGroupPanel,
	type DockviewIDisposable,
	type IDockviewPanel,
	Orientation,
	type PanelTransfer,
	type Position,
	type SerializedDockview,
} from "dockview-react";
import { z } from "zod";
import { reportDefect } from "../session.ts";
import { POPOUT_PATH } from "./popout.ts";

export const VIEW_COMPONENT = "view";

export type SplitDirection = "right" | "below";

const SPLIT_POSITION: Readonly<Record<SplitDirection, Position>> = {
	right: "right",
	below: "bottom",
};

export type LayoutAction =
	| { readonly kind: "move"; readonly region: Region }
	| { readonly kind: "split"; readonly direction: SplitDirection }
	| { readonly kind: "float" }
	| { readonly kind: "dock" }
	| { readonly kind: "popOut" }
	| { readonly kind: "close" };

export type SavedRegions = Readonly<Record<string, unknown>>;

export type ArrangedRegions = Readonly<
	Partial<Record<Region, SerializedDockview>>
>;

type DockedRegion = {
	readonly api: DockviewApi;
	readonly subscriptions: readonly DockviewIDisposable[];
};

type PlacedView = {
	readonly region: Region;
	readonly api: DockviewApi;
	readonly docked: IDockviewPanel;
};

const DIRECTION_OF_DROP: Readonly<
	Record<Position, "above" | "below" | "left" | "right" | "within">
> = {
	top: "above",
	bottom: "below",
	left: "left",
	right: "right",
	center: "within",
};

export type DockingLayoutOptions = {
	readonly views: readonly ShellView[];
	readonly locale: Locale;
	readonly saved: SavedRegions | null;
	readonly onChange: (arranged: ArrangedRegions) => void;
	/** Receives what made a saved region unusable. */
	readonly reportError: (error: unknown) => void;
};

/**
 * The docking surfaces of the regions of one layout. Without a saved layout
 * each view opens in its first allowed region; with one, each region shows
 * what was saved for it and no view opens by itself. Once every region is
 * attached, `startReporting()` takes the arrangement as it stands as the
 * starting point; from then on it reports the arrangement of every region
 * whenever it differs from the one reported last.
 */
export class DockingLayout {
	readonly #views: ReadonlyMap<string, ShellView>;
	readonly #locale: Locale;
	readonly #saved: SavedRegions | null;
	readonly #onChange: (arranged: ArrangedRegions) => void;
	readonly #reportError: (error: unknown) => void;
	readonly #regions = new Map<Region, DockedRegion>();
	#reported: string | null = null;
	#isReporting = false;

	constructor({
		views,
		locale,
		saved,
		onChange,
		reportError,
	}: DockingLayoutOptions) {
		this.#views = new Map(views.map((view) => [view.id, view]));
		this.#locale = locale;
		this.#saved = saved;
		this.#onChange = onChange;
		this.#reportError = reportError;
	}

	findView(viewId: string): ShellView | undefined {
		return this.#views.get(viewId);
	}

	attach(region: Region, api: DockviewApi): void {
		const previous = this.#regions.get(region);
		if (previous !== undefined) this.detach(region, previous.api);
		const popoutThemes = new Map<Window, DockviewIDisposable>();
		this.#regions.set(region, {
			api,
			subscriptions: [
				api.onUnhandledDragOver((event) => {
					const viewId = draggedViewOf(event.getData());
					if (viewId !== undefined && this.#accepts(region, viewId))
						event.accept();
				}),
				api.onDidDrop((event) => this.#receive(region, event)),
				api.onDidLayoutChange(() => {
					keepDropTarget(api);
					this.#reportChange();
				}),
				api.onDidAddPopoutGroup(({ window }) => {
					window.document.documentElement.lang = this.#locale;
					popoutThemes.set(window, mirrorTheme(document, window.document));
				}),
				api.onWillClosePopoutWindow(({ window }) => {
					popoutThemes.get(window)?.dispose();
					popoutThemes.delete(window);
				}),
				{
					dispose: () => {
						for (const mirror of popoutThemes.values()) mirror.dispose();
						popoutThemes.clear();
					},
				},
			],
		});
		if (this.#saved === null) this.#openViewsStartingIn(region);
		else this.#restore(region, api, this.#saved[region]);
		keepDropTarget(api);
		this.#reportChange();
	}

	/**
	 * Called once every region of the first render is attached. A restored
	 * layout is not reported, since it is what was saved; without a saved
	 * layout the arrangement of every region is reported once, so the first
	 * display is saved whole rather than region by region.
	 */
	startReporting(): void {
		if (this.#isReporting) return;
		this.#isReporting = true;
		const arranged = this.#arrangement();
		this.#reported = JSON.stringify(arranged);
		if (this.#saved === null) this.#onChange(arranged);
	}

	#reportChange(): void {
		if (!this.#isReporting) return;
		const arranged = this.#arrangement();
		const serialized = JSON.stringify(arranged);
		if (serialized === this.#reported) return;
		this.#reported = serialized;
		this.#onChange(arranged);
	}

	#arrangement(): ArrangedRegions {
		return Object.fromEntries(
			[...this.#regions].map(([region, { api }]) => [region, api.toJSON()]),
		);
	}

	detach(region: Region, api: DockviewApi): void {
		const docked = this.#regions.get(region);
		if (docked?.api !== api) return;
		for (const subscription of docked.subscriptions) subscription.dispose();
		this.#regions.delete(region);
	}

	open(viewId: string): void {
		const placed = this.#find(viewId);
		if (placed !== undefined) {
			placed.docked.api.setActive();
			return;
		}
		const view = this.#views.get(viewId);
		const region = view?.regions.find((each) => this.#regions.has(each));
		if (view !== undefined && region !== undefined)
			this.#addTo(region, view, undefined);
	}

	actionsFor(viewId: string): readonly LayoutAction[] {
		const allowed: readonly Region[] = this.#views.get(viewId)?.regions ?? [];
		const placed = this.#find(viewId);
		if (placed === undefined) return [];
		const location = placed.docked.api.location.type;
		const moves = REGIONS.filter(
			(region) =>
				region !== placed.region &&
				allowed.includes(region) &&
				this.#regions.has(region),
		).map((region) => ({ kind: "move", region }) as const);
		const canSplit =
			location === "grid" && placed.docked.api.group.panels.length > 1;
		return [
			...moves,
			...(canSplit
				? ([
						{ kind: "split", direction: "right" },
						{ kind: "split", direction: "below" },
					] as const)
				: []),
			...(location === "grid" ? [{ kind: "float" } as const] : []),
			...(location === "floating" ? [{ kind: "dock" } as const] : []),
			...(location === "popout" ? [] : [{ kind: "popOut" } as const]),
			{ kind: "close" },
		];
	}

	perform(viewId: string, action: LayoutAction): void {
		const placed = this.#find(viewId);
		if (placed === undefined) return;
		const { api, docked } = placed;
		switch (action.kind) {
			case "move":
				this.#move(viewId, action.region, undefined);
				return;
			case "split":
				docked.api.moveTo({
					group: docked.api.group,
					position: SPLIT_POSITION[action.direction],
				});
				return;
			case "float":
				api.addFloatingGroup(docked);
				return;
			case "dock":
				this.#dock(api, docked);
				return;
			case "popOut":
				void api.addPopoutGroup(docked, { popoutUrl: POPOUT_PATH });
				return;
			case "close":
				docked.api.close();
				return;
		}
	}

	#openViewsStartingIn(region: Region): void {
		for (const view of this.#views.values())
			if (view.regions[0] === region && this.#find(view.id) === undefined)
				this.#addTo(region, view, undefined);
	}

	#restore(region: Region, api: DockviewApi, saved: unknown): void {
		if (saved === undefined) return;
		const restored = this.#findRestored(api, saved);
		if (restored === undefined) {
			this.#openViewsStartingIn(region);
			return;
		}
		for (const [id, state] of Object.entries(restored.panels)) {
			const view = this.#views.get(id);
			const docked = api.getPanel(id);
			if (docked !== undefined && view !== undefined)
				docked.api.setTitle(view.title);
			if (docked === undefined && this.#find(id) === undefined)
				this.#addPanel(region, id, view?.title ?? state.title ?? id, undefined);
		}
	}

	/**
	 * Restores a region without its popouts: a browser blocks a window that no
	 * click opened, so the views of a popout return into the grid instead.
	 * Returns the restored state, or nothing for a saved state that is unusable,
	 * which is reported.
	 */
	#findRestored(
		api: DockviewApi,
		saved: unknown,
	): SerializedRegion | undefined {
		const read = SERIALIZED_REGION.safeParse(saved);
		if (!read.success) {
			reportDefect(read.error, this.#reportError);
			return undefined;
		}
		try {
			api.fromJSON({ ...read.data, popoutGroups: [] });
			return read.data;
		} catch (error) {
			// dockview has no error type of its own: it throws a plain Error for a
			// state it cannot read, and its deserializers may fail with any Error on
			// a node of an unexpected shape. Any Error thus means an unusable state.
			if (!(error instanceof Error)) throw error;
			reportDefect(error, this.#reportError);
			return undefined;
		}
	}

	#accepts(region: Region, viewId: string): boolean {
		return this.#views.get(viewId)?.regions.includes(region) ?? false;
	}

	#receive(region: Region, event: DockviewDidDropEvent): void {
		const viewId = draggedViewOf(event.getData());
		if (viewId === undefined) return;
		this.#move(viewId, region, placementOf(event.group, event.position));
	}

	#move(
		viewId: string,
		region: Region,
		placement: AddPanelPositionOptions | undefined,
	): void {
		const view = this.#views.get(viewId);
		const placed = this.#find(viewId);
		if (view === undefined || placed === undefined) return;
		if (placed.region === region || !this.#accepts(region, viewId)) return;
		if (!this.#regions.has(region)) return;
		placed.api.removePanel(placed.docked);
		this.#addTo(region, view, placement);
	}

	#dock(api: DockviewApi, docked: IDockviewPanel): void {
		const inGrid = findShownGridGroup(api);
		if (inGrid === undefined) docked.api.moveTo({ position: "right" });
		else docked.api.moveTo({ group: inGrid, position: "center" });
	}

	#addTo(
		region: Region,
		view: ShellView,
		placement: AddPanelPositionOptions | undefined,
	): void {
		this.#addPanel(region, view.id, view.title, placement);
	}

	#addPanel(
		region: Region,
		id: string,
		title: string,
		placement: AddPanelPositionOptions | undefined,
	): void {
		const docked = this.#regions.get(region);
		if (docked === undefined) return;
		const position = placement ?? inGridOf(docked.api);
		docked.api.addPanel({
			id,
			component: VIEW_COMPONENT,
			title,
			...(position === undefined ? {} : { position }),
		});
	}

	#find(viewId: string): PlacedView | undefined {
		for (const [region, { api }] of this.#regions) {
			const docked = api.getPanel(viewId);
			if (docked !== undefined) return { region, api, docked };
		}
		return undefined;
	}
}

const SERIALIZED_GROUP = z.looseObject({
	type: z.literal("leaf"),
	data: z.looseObject({ id: z.string(), views: z.array(z.string()) }),
});

const SERIALIZED_BRANCH = z.looseObject({
	type: z.literal("branch"),
	get data() {
		return z.array(z.union([SERIALIZED_BRANCH, SERIALIZED_GROUP]));
	},
});

/**
 * What dockview requires of the state of a region, as far as its types say:
 * every field without which `fromJSON` may not be called. The optional fields
 * (floating groups, sizes, the active group) pass through unread, so a state
 * that passes can still be one dockview refuses.
 */
const SERIALIZED_REGION = z.looseObject({
	grid: z.looseObject({
		root: SERIALIZED_BRANCH,
		height: z.number(),
		width: z.number(),
		orientation: z.enum(Orientation),
	}),
	panels: z.record(
		z.string(),
		z.looseObject({ id: z.string(), title: z.string().exactOptional() }),
	),
});

type SerializedRegion = z.infer<typeof SERIALIZED_REGION>;

function draggedViewOf(data: PanelTransfer | undefined): string | undefined {
	return data?.panelId ?? undefined;
}

function placementOf(
	group: DockviewGroupPanel | undefined,
	position: Position,
): AddPanelPositionOptions | undefined {
	if (group !== undefined)
		return { referenceGroup: group, direction: DIRECTION_OF_DROP[position] };
	return position === "center"
		? undefined
		: { direction: DIRECTION_OF_DROP[position] };
}

function keepDropTarget(api: DockviewApi): void {
	if (findShownGridGroup(api) === undefined) api.addGroup();
}

function findShownGridGroup(api: DockviewApi): DockviewGroupPanel | undefined {
	return api.groups.find(
		(group) => group.api.location.type === "grid" && group.api.isVisible,
	);
}

function inGridOf(api: DockviewApi): AddPanelPositionOptions | undefined {
	const group = findShownGridGroup(api);
	return group === undefined
		? undefined
		: { referenceGroup: group, direction: "within" };
}

/**
 * Keeps the theme of a popout window equal to that of the shell that opened
 * it, since a popout copies the styles of the shell but not its root element.
 */
function mirrorTheme(shell: Document, popout: Document): DockviewIDisposable {
	const copy = () => {
		const theme = shell.documentElement.getAttribute(THEME_ATTRIBUTE);
		if (theme === null) popout.documentElement.removeAttribute(THEME_ATTRIBUTE);
		else popout.documentElement.setAttribute(THEME_ATTRIBUTE, theme);
	};
	copy();
	const observer = new MutationObserver(copy);
	observer.observe(shell.documentElement, {
		attributes: true,
		attributeFilter: [THEME_ATTRIBUTE],
	});
	return { dispose: () => observer.disconnect() };
}
