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
	useContext,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
} from "react";
import { SHELL_MESSAGES } from "../messages.ts";
import { isCompactSize, type Size } from "./compact.ts";
import {
	DockingLayout,
	type LayoutAction,
	type SplitDirection,
	VIEW_COMPONENT,
} from "./docking-layout.ts";
import { POPOUT_PATH } from "./popout.ts";

type ShellMessages = (typeof SHELL_MESSAGES)["en"];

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

export function useDockingLayout(views: readonly ShellView[]): {
	readonly docking: DockingLayout;
	readonly layout: LayoutApi;
} {
	const locale = useLocale();
	return useMemo(() => {
		const docking = new DockingLayout(views, locale);
		return {
			docking,
			layout: {
				Region: RegionDock,
				openView: (viewId: string) => docking.open(viewId),
			},
		};
	}, [views, locale]);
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
	const docking = useDocking();
	const container = useRef<HTMLDivElement>(null);
	const messages = useMessages(SHELL_MESSAGES);
	const attached = useRef<DockviewApi | null>(null);
	const [api, setApi] = useState<DockviewApi | null>(null);
	const [hasPopoutFailed, setHasPopoutFailed] = useState(false);
	useEffect(
		() => () => {
			if (attached.current !== null) docking.detach(region, attached.current);
		},
		[docking, region],
	);
	useEffect(() => {
		if (api === null) return;
		const subscriptions = [
			api.onDidOpenPopoutWindowFail(() => setHasPopoutFailed(true)),
			api.onDidAddPopoutGroup(() => setHasPopoutFailed(false)),
		];
		return () => {
			for (const subscription of subscriptions) subscription.dispose();
		};
	}, [api]);
	useEffect(() => {
		if (container.current === null) return;
		const observer = withoutStackingLevels(container.current);
		return () => observer.disconnect();
	}, []);
	return (
		<RegionContext value={region}>
			<div
				ref={container}
				className="flex h-full w-full flex-col [&_.dv-tab:focus-visible]:outline-2 [&_.dv-tab:focus-visible]:outline-ring [&_.dv-tab:focus-visible]:-outline-offset-2"
			>
				{hasPopoutFailed && (
					<p role="alert" className="shrink-0 p-2 text-destructive text-sm">
						{messages.popOutFailed}
					</p>
				)}
				<div className="min-h-0 flex-1">
					<DockviewReact
						theme={themeLight}
						components={COMPONENTS}
						defaultTabComponent={ViewTab}
						watermarkComponent={EmptyRegion}
						rightHeaderActionsComponent={LayoutActions}
						popoutUrl={POPOUT_PATH}
						noPanelsOverlay="emptyGroup"
						onReady={({ api }) => {
							attached.current = api;
							setApi(api);
							docking.attach(region, api);
						}}
					/>
				</div>
			</div>
		</RegionContext>
	);
}

const STACKING_LEVEL = "aria-level";

function withoutStackingLevels(container: HTMLElement): MutationObserver {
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
	return observer;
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
	const [size, setSize] = useState<Size>({
		width: api.width,
		height: api.height,
	});
	useEffect(() => {
		const subscription = api.onDidDimensionsChange(({ width, height }) =>
			setSize({ width, height }),
		);
		return () => subscription.dispose();
	}, [api]);
	const isCompact = isCompactSize(size);
	const layout = useMemo(() => ({ region, isCompact }), [region, isCompact]);
	const View = docking.findView(api.id)?.component;
	if (View === undefined) return null;
	return (
		<ViewLayoutProvider value={layout}>
			<div className="h-full overflow-auto p-4">
				<View />
			</div>
		</ViewLayoutProvider>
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

function regionName(region: Region, messages: ShellMessages): string {
	const names: Record<Region, string> = {
		topbar: messages.regionTopbar,
		navigation: messages.regionNavigation,
		main: messages.regionMain,
		sidebar: messages.regionSidebar,
		statusBar: messages.regionStatusBar,
	};
	return names[region];
}
