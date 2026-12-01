import {
	type Locale,
	REGIONS,
	type Region,
	type ShellView,
} from "@workbench/sdk/client";
import type {
	AddPanelPositionOptions,
	DockviewApi,
	DockviewDidDropEvent,
	DockviewGroupPanel,
	IDockviewPanel,
	PanelTransfer,
	Position,
} from "dockview-react";
import { POPOUT_PATH } from "./popout.ts";

/** The name under which every region renders a view; dockview's ID of it is the ID of the view. */
export const VIEW_COMPONENT = "view";

export type SplitDirection = "right" | "below";

const SPLIT_POSITION: Readonly<Record<SplitDirection, Position>> = {
	right: "right",
	below: "bottom",
};

/** What a user can do with a view by keyboard, in the order the shell offers it. */
export type LayoutAction =
	| { readonly kind: "move"; readonly region: Region }
	| { readonly kind: "split"; readonly direction: SplitDirection }
	| { readonly kind: "float" }
	| { readonly kind: "dock" }
	| { readonly kind: "popOut" }
	| { readonly kind: "close" };

type DockedRegion = {
	readonly api: DockviewApi;
	readonly subscriptions: readonly { dispose(): void }[];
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

/**
 * Keeps the views of the shell in the regions of the layout. Each region is an
 * own docking area; a view moves between them only into a region it allows.
 */
export class DockingLayout {
	readonly #views: ReadonlyMap<string, ShellView>;
	readonly #locale: Locale;
	readonly #regions = new Map<Region, DockedRegion>();

	constructor(views: readonly ShellView[], locale: Locale) {
		this.#views = new Map(views.map((view) => [view.id, view]));
		this.#locale = locale;
	}

	findView(viewId: string): ShellView | undefined {
		return this.#views.get(viewId);
	}

	attach(region: Region, api: DockviewApi): void {
		const previous = this.#regions.get(region);
		if (previous !== undefined) this.detach(region, previous.api);
		this.#regions.set(region, {
			api,
			subscriptions: [
				api.onUnhandledDragOver((event) => {
					const viewId = draggedViewOf(event.getData());
					if (viewId !== undefined && this.#accepts(region, viewId))
						event.accept();
				}),
				api.onDidDrop((event) => this.#receive(region, event)),
				api.onDidLayoutChange(() => keepDropTarget(api)),
				api.onDidAddPopoutGroup(({ window }) => {
					window.document.documentElement.lang = this.#locale;
				}),
			],
		});
		for (const view of this.#views.values())
			if (view.regions[0] === region && this.#find(view.id) === undefined)
				this.#addTo(region, view, undefined);
		keepDropTarget(api);
	}

	/** Forgets the region, unless it has been attached anew with another docking area since. */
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
		const view = this.#views.get(viewId);
		const placed = this.#find(viewId);
		if (view === undefined || placed === undefined) return [];
		const location = placed.docked.api.location.type;
		const moves = REGIONS.filter(
			(region) =>
				region !== placed.region &&
				view.regions.includes(region) &&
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
				// A blocked popup leaves the view where it was; there is nothing to report.
				void api.addPopoutGroup(docked, { popoutUrl: POPOUT_PATH });
				return;
			case "close":
				docked.api.close();
				return;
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
		const docked = this.#regions.get(region);
		if (docked === undefined) return;
		const position = placement ?? inGridOf(docked.api);
		docked.api.addPanel({
			id: view.id,
			component: VIEW_COMPONENT,
			title: view.title,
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

// dockview drags a whole group without a panel ID; only a single view moves between regions.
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

// A region without a group in its grid would refuse every view dragged in from
// another region: only a group asks the shell whether to accept a foreign view.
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
