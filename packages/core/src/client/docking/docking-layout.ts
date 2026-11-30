import { REGIONS, type Region, type ShellView } from "@workbench/sdk/client";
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

/** The name under which every region renders a view; the panel ID is the ID of the view. */
export const VIEW_COMPONENT = "view";

export type SplitDirection = "right" | "below";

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
	readonly panel: IDockviewPanel;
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
	readonly #regions = new Map<Region, DockedRegion>();

	constructor(views: readonly ShellView[]) {
		this.#views = new Map(views.map((view) => [view.id, view]));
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
					if (this.#accepts(region, event.getData())) event.accept();
				}),
				api.onDidDrop((event) => this.#receive(region, event)),
				api.onDidLayoutChange(() => keepDropTarget(api)),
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
			placed.panel.api.setActive();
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
		const location = placed.panel.api.location.type;
		const moves = REGIONS.filter(
			(region) =>
				region !== placed.region &&
				view.regions.includes(region) &&
				this.#regions.has(region),
		).map((region) => ({ kind: "move", region }) as const);
		const canSplit =
			location === "grid" && placed.panel.api.group.panels.length > 1;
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
		const { api, panel } = placed;
		switch (action.kind) {
			case "move":
				this.#move(viewId, action.region, undefined);
				return;
			case "split":
				panel.api.moveTo({
					group: panel.api.group,
					position: action.direction === "right" ? "right" : "bottom",
				});
				return;
			case "float":
				api.addFloatingGroup(panel);
				return;
			case "dock":
				this.#dock(api, panel);
				return;
			case "popOut":
				// A blocked popup leaves the view where it was; there is nothing to report.
				void api.addPopoutGroup(panel, { popoutUrl: POPOUT_PATH });
				return;
			case "close":
				panel.api.close();
				return;
		}
	}

	#accepts(region: Region, data: PanelTransfer | undefined): boolean {
		if (data === undefined || data.panelId === null) return false;
		return this.#views.get(data.panelId)?.regions.includes(region) ?? false;
	}

	#receive(region: Region, event: DockviewDidDropEvent): void {
		const data = event.getData();
		if (data === undefined || data.panelId === null) return;
		if (!this.#accepts(region, data)) return;
		this.#move(data.panelId, region, placementOf(event.group, event.position));
	}

	#move(
		viewId: string,
		region: Region,
		placement: AddPanelPositionOptions | undefined,
	): void {
		const view = this.#views.get(viewId);
		const placed = this.#find(viewId);
		if (view === undefined || placed === undefined) return;
		if (placed.region === region || !view.regions.includes(region)) return;
		if (!this.#regions.has(region)) return;
		placed.api.removePanel(placed.panel);
		this.#addTo(region, view, placement);
	}

	#dock(api: DockviewApi, panel: IDockviewPanel): void {
		const docked = api.groups.find(
			(group) => group.api.location.type === "grid",
		);
		if (docked === undefined) panel.api.moveTo({ position: "right" });
		else panel.api.moveTo({ group: docked, position: "center" });
	}

	#addTo(
		region: Region,
		view: ShellView,
		placement: AddPanelPositionOptions | undefined,
	): void {
		const docked = this.#regions.get(region);
		if (docked === undefined) return;
		docked.api.addPanel({
			id: view.id,
			component: VIEW_COMPONENT,
			title: view.title,
			...(placement === undefined ? {} : { position: placement }),
		});
	}

	#find(viewId: string): PlacedView | undefined {
		for (const [region, { api }] of this.#regions) {
			const panel = api.getPanel(viewId);
			if (panel !== undefined) return { region, api, panel };
		}
		return undefined;
	}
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
	if (!api.groups.some((group) => group.api.location.type === "grid"))
		api.addGroup();
}
