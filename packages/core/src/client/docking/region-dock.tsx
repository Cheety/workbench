import type {
	LayoutApi,
	Region,
	RegionProps,
	ShellView,
} from "@workbench/sdk/client";
import { Button, useLocale, useMessages } from "@workbench/ui";
import { ViewLayoutProvider } from "@workbench/ui/shell";
import {
	type DockviewApi,
	DockviewDefaultTab,
	DockviewReact,
	type IDockviewHeaderActionsProps,
	type IDockviewPanelHeaderProps,
	type IDockviewPanelProps,
	themeLight,
} from "dockview-react";
import {
	createContext,
	type ReactNode,
	useCallback,
	useContext,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { useHeld } from "../held-value.ts";
import { regionName, SHELL_MESSAGES, type ShellMessages } from "../messages.ts";
import { RegionContributionBar } from "../region-contributions.tsx";
import { isCompactSize } from "./compact.ts";
import {
	type ArrangedRegions,
	DockingLayout,
	type LayoutAction,
	type SavedRegions,
	type SplitDirection,
	VIEW_COMPONENT,
} from "./docking-layout.ts";
import { POPOUT_PATH } from "./popout.ts";

const DockingContext = createContext<DockingLayout | null>(null);

const RegionContext = createContext<Region | null>(null);

export class OutsideDockingLayoutError extends Error {
	constructor() {
		super("a region or a view was rendered outside of the docking layout");
		this.name = "OutsideDockingLayoutError";
	}
}

function useDocking(): DockingLayout {
	const docking = useContext(DockingContext);
	if (docking === null) throw new OutsideDockingLayoutError();
	return docking;
}

function useRegion(): Region {
	const region = useContext(RegionContext);
	if (region === null) throw new OutsideDockingLayoutError();
	return region;
}

export type DockingLayoutSource = {
	readonly views: readonly ShellView[];
	readonly saved: SavedRegions | null;
	readonly onChange: (arranged: ArrangedRegions) => void;
};

export function useDockingLayout({
	views,
	saved,
	onChange,
}: DockingLayoutSource): {
	readonly docking: DockingLayout;
	readonly layout: LayoutApi;
} {
	const locale = useLocale();
	const arranged = useHeld(
		[views, locale, saved, onChange],
		(views, locale, saved, onChange) => {
			const docking = new DockingLayout({
				views,
				locale,
				saved,
				onChange,
				reportError,
			});
			return {
				docking,
				layout: {
					Region: RegionDock,
					openView: (viewId: string) => docking.open(viewId),
				},
			};
		},
	);
	useReportingOnceRegionsAttached(arranged.docking);
	return arranged;
}

function useReportingOnceRegionsAttached(docking: DockingLayout): void {
	// The effects of the regions below run first, so every region the layout
	// renders at once is attached when the docking layout starts reporting.
	useEffect(() => docking.startReporting(), [docking]);
}

export function DockingProvider({
	docking,
	children,
}: {
	readonly docking: DockingLayout;
	readonly children: ReactNode;
}) {
	return <DockingContext value={docking}>{children}</DockingContext>;
}

const COMPONENTS = { [VIEW_COMPONENT]: DockedView };

function RegionDock({ region }: RegionProps) {
	const attach = useRegionAttachment(region);
	return (
		<RegionContext value={region}>
			<div className="flex h-full w-full flex-col">
				<RegionContributionBar region={region} place="header" />
				<RegionContributionBar region={region} place="toolbar" />
				<div
					ref={keepWithoutStackingLevels}
					className="min-h-0 w-full flex-1 [&_.dv-tab:focus-visible]:outline-2 [&_.dv-tab:focus-visible]:outline-ring [&_.dv-tab:focus-visible]:-outline-offset-2"
				>
					<DockviewReact
						theme={themeLight}
						components={COMPONENTS}
						defaultTabComponent={ViewTab}
						watermarkComponent={EmptyRegion}
						rightHeaderActionsComponent={LayoutActions}
						popoutUrl={POPOUT_PATH}
						noPanelsOverlay="emptyGroup"
						onReady={({ api }) => attach(api)}
					/>
				</div>
				<RegionContributionBar region={region} place="footer" />
			</div>
		</RegionContext>
	);
}

function useRegionAttachment(region: Region): (api: DockviewApi) => void {
	const docking = useDocking();
	const ready = useRef<DockviewApi | null>(null);
	useEffect(() => {
		// DockviewReact calls onReady in its own effect, which runs before this
		// one; StrictMode replays this effect, so it attaches again after the
		// detach of its cleanup.
		const api = ready.current;
		if (api === null) return;
		docking.attach(region, api);
		return () => docking.detach(region, api);
	}, [docking, region]);
	return (api) => {
		ready.current = api;
	};
}

const STACKING_LEVEL = "aria-level";

function keepWithoutStackingLevels(
	container: HTMLElement | null,
): (() => void) | undefined {
	if (container === null) return;
	const observer = new MutationObserver(() => {
		for (const dialog of container.querySelectorAll(
			`[role="dialog"][${STACKING_LEVEL}]`,
		))
			dialog.removeAttribute(STACKING_LEVEL);
	});
	observer.observe(container, {
		subtree: true,
		childList: true,
		attributes: true,
		attributeFilter: [STACKING_LEVEL],
	});
	return () => observer.disconnect();
}

function ViewTab(props: IDockviewPanelHeaderProps) {
	return <DockviewDefaultTab {...props} hideClose />;
}

function EmptyRegion() {
	const messages = useMessages(SHELL_MESSAGES);
	return (
		<p className="p-2 text-muted-foreground text-sm">{messages.emptyRegion}</p>
	);
}

function DockedView({ api }: IDockviewPanelProps) {
	const docking = useDocking();
	const region = useRegion();
	const isCompact = useIsCompact(api);
	const hasBeenShown = useHasBeenShown(api);
	const layout = useMemo(() => ({ region, isCompact }), [region, isCompact]);
	const View = docking.findView(api.id)?.component;
	if (View === undefined) return <MissingView />;
	if (!hasBeenShown) return null;
	return (
		<ViewLayoutProvider value={layout}>
			<div className="h-full overflow-auto p-4">
				<View />
			</div>
		</ViewLayoutProvider>
	);
}

type PanelApi = IDockviewPanelProps["api"];

function useIsCompact(api: PanelApi): boolean {
	const subscribe = useCallback(
		(onChange: () => void) => {
			const subscription = api.onDidDimensionsChange(onChange);
			return () => subscription.dispose();
		},
		[api],
	);
	return useSyncExternalStore(subscribe, () =>
		isCompactSize({ width: api.width, height: api.height }),
	);
}

function useHasBeenShown(api: PanelApi): boolean {
	const subscribe = useCallback(
		(onChange: () => void) => {
			const subscription = api.onDidVisibilityChange(onChange);
			return () => subscription.dispose();
		},
		[api],
	);
	const isVisible = useSyncExternalStore(subscribe, () => api.isVisible);
	const [hasBeenShown, setHasBeenShown] = useState(isVisible);
	if (isVisible && !hasBeenShown) setHasBeenShown(true);
	return hasBeenShown;
}

function MissingView() {
	const messages = useMessages(SHELL_MESSAGES);
	return (
		<p className="p-4 text-muted-foreground text-sm">
			{messages.pluginNotInstalled}
		</p>
	);
}

function LayoutActions({ activePanel }: IDockviewHeaderActionsProps) {
	const docking = useDocking();
	const messages = useMessages(SHELL_MESSAGES);
	const dialog = useRef<HTMLDialogElement>(null);
	const headingId = useId();
	const [actions, setActions] = useState<readonly LayoutAction[]>([]);
	if (activePanel === undefined) return null;
	const viewId = activePanel.id;
	const label = messages.layoutActionsFor.replace(
		"{view}",
		() => activePanel.title ?? viewId,
	);
	return (
		<>
			<Button
				variant="ghost"
				size="sm"
				aria-label={label}
				aria-haspopup="dialog"
				onClick={() => {
					setActions(docking.actionsFor(viewId));
					dialog.current?.showModal();
				}}
			>
				{messages.layoutActions}
			</Button>
			<dialog
				ref={dialog}
				aria-labelledby={headingId}
				className="m-auto rounded-lg border bg-background p-4 text-foreground shadow-lg backdrop:bg-black/40"
			>
				<h2 id={headingId} className="mb-3 font-semibold">
					{label}
				</h2>
				<ul className="grid gap-1">
					{actions.map((action) => (
						<li key={actionKey(action)}>
							<Button
								variant="outline"
								className="w-full justify-start"
								onClick={() => {
									dialog.current?.close();
									docking.perform(viewId, action);
								}}
							>
								{actionLabel(action, messages)}
							</Button>
						</li>
					))}
				</ul>
				<Button
					className="mt-3"
					variant="ghost"
					onClick={() => dialog.current?.close()}
				>
					{messages.cancel}
				</Button>
			</dialog>
		</>
	);
}

function actionKey(action: LayoutAction): string {
	switch (action.kind) {
		case "move":
			return `move-${action.region}`;
		case "split":
			return `split-${action.direction}`;
		case "float":
		case "dock":
		case "popOut":
		case "close":
			return action.kind;
	}
}

function actionLabel(action: LayoutAction, messages: ShellMessages): string {
	switch (action.kind) {
		case "move":
			return messages.moveTo.replace("{region}", () =>
				regionName(action.region, messages),
			);
		case "split":
			return splitLabel(action.direction, messages);
		case "float":
			return messages.float;
		case "dock":
			return messages.dock;
		case "popOut":
			return messages.popOut;
		case "close":
			return messages.closeView;
	}
}

function splitLabel(
	direction: SplitDirection,
	messages: ShellMessages,
): string {
	const labels: Record<SplitDirection, string> = {
		right: messages.splitRight,
		below: messages.splitDown,
	};
	return labels[direction];
}
