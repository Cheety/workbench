import type {
	CommandContext,
	LayoutApi,
	Locale,
	ShellView,
} from "@workbench/sdk/client";
import { LocaleProvider, useMessages } from "@workbench/ui";
import { ShellWorkspaceProvider } from "@workbench/ui/shell";
import {
	type Ref,
	Suspense,
	useCallback,
	useEffect,
	useEffectEvent,
	useImperativeHandle,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import {
	type ActivePlugin,
	type ClientPlugins,
	isSamePluginSet,
	type LayoutPlugin,
	type ShellCommand,
} from "./client-plugins.ts";
import { CommandCenter } from "./command-center.tsx";
import { RESET_LAYOUT_COMMAND } from "./commands.ts";
import { useIsOnline } from "./connectivity.ts";
import { DevPanelDialog } from "./dev-panel-dialog.tsx";
import type {
	ArrangedRegions,
	SavedRegions,
} from "./docking/docking-layout.ts";
import { DockingProvider, useDockingLayout } from "./docking/region-dock.tsx";
import { latestRequest } from "./latest-request.ts";
import { LayoutBar } from "./layout-bar.tsx";
import { LoginForm } from "./login-form.tsx";
import { SHELL_MESSAGES } from "./messages.ts";
import { Notice } from "./notice.tsx";
import { listOverrides, loadShellPlugins } from "./overrides.ts";
import { PluginAdministrationPage } from "./plugin-administration-page.tsx";
import {
	type LoadChunk,
	PluginChunks,
	type RequestChunkStatus,
} from "./plugin-chunks.ts";
import { PluginStylesheets } from "./plugin-stylesheets.ts";
import type { OpenChannels, RealtimeChannels } from "./realtime-channels.ts";
import { RegionContributionsProvider } from "./region-contributions.tsx";
import {
	findSession,
	listActivePlugins,
	logOut,
	reportDefect,
	type Session,
} from "./session.ts";
import { type ListedSetting, listPersonalSettings } from "./settings-api.ts";
import { SettingsDialog } from "./settings-dialog.tsx";
import {
	addressShowing,
	isPluginAdministrationAddress,
	PLUGIN_ADMINISTRATION_ADDRESS,
	readAddress,
	type ShownAddress,
} from "./shell-address.ts";
import {
	showDefaultTheme,
	showTheme,
	THEME_SETTING_ID,
	themeHintsOf,
	themeOf,
	themeSettingLabels,
} from "./theme.ts";
import {
	adoptWorkspaceLayout,
	findLayout,
	findWorkspaceLayout,
	listWorkspaceLayouts,
	listWorkspaces,
	publishLayout,
	saveLayout,
	shellWorkspaceOf,
} from "./workspace-api.ts";
import {
	WorkspaceLayout,
	type WorkspaceLayoutState,
} from "./workspace-layout.ts";

type ShellState =
	| { readonly kind: "checking_session" }
	| { readonly kind: "logged_out" }
	| { readonly kind: "loading_plugins"; readonly session: Session }
	| { readonly kind: "administering_plugins"; readonly session: Session }
	| {
			readonly kind: "ready";
			readonly session: Session;
			readonly active: readonly ActivePlugin[];
			readonly plugins: ClientPlugins;
	  }
	| { readonly kind: "failed"; readonly session: Session | null };

export type ShellProps = {
	/** Read once, when the shell mounts. */
	readonly loadChunk: LoadChunk;
	/** Read once, when the shell mounts. */
	readonly requestChunkStatus: RequestChunkStatus;
	readonly openChannels: OpenChannels;
	readonly locale: Locale;
};

export function Shell(props: ShellProps) {
	return (
		<LocaleProvider locale={props.locale}>
			<ShellContent {...props} />
		</LocaleProvider>
	);
}

function ShellContent({
	loadChunk,
	requestChunkStatus,
	openChannels,
	locale,
}: ShellProps) {
	const messages = useMessages(SHELL_MESSAGES);
	const [stylesheets] = useState(() => new PluginStylesheets(document));
	const [chunks] = useState(
		() =>
			new PluginChunks(
				async (chunk) => {
					const [code] = await Promise.all([
						loadChunk(chunk),
						stylesheets.linkFor(chunk),
					]);
					return code;
				},
				requestChunkStatus,
				reloadShell,
			),
	);
	const [state, setState] = useState<ShellState>({ kind: "checking_session" });
	const isOnline = useIsOnline();
	useWindowOnline(() =>
		setState((current) =>
			current.kind === "failed" ? { kind: "checking_session" } : current,
		),
	);

	const showLoggedOut = () => {
		showDefaultTheme(document, themeHintsOf(window));
		setState({ kind: "logged_out" });
	};
	const openSession = (session: Session) => {
		if (
			session.isInstanceAdmin &&
			isPluginAdministrationAddress(window.location.search)
		) {
			setState({ kind: "administering_plugins", session });
			return;
		}
		setState({ kind: "loading_plugins", session });
		let active: readonly ActivePlugin[] = [];
		loadShellPlugins(
			{
				activePlugins: async () => {
					active = await listActivePlugins();
					stylesheets.offer(active);
					return active;
				},
				overrides: () => listOverrides(session),
			},
			chunks,
			locale,
		).then(
			(plugins) => setState({ kind: "ready", session, active, plugins }),
			(error: unknown) => {
				reportDefect(error, reportError);
				setState({ kind: "failed", session });
			},
		);
	};
	const showFailed = useCallback(
		(session: Session) => setState({ kind: "failed", session }),
		[],
	);
	useSessionCheck({
		isChecking: state.kind === "checking_session",
		onChecked: (session) =>
			session === null ? showLoggedOut() : openSession(session),
		onFailed: () => setState({ kind: "failed", session: null }),
	});

	if (!isOnline && state.kind !== "ready")
		return <Notice text={messages.offline} />;
	switch (state.kind) {
		case "checking_session":
		case "loading_plugins":
			return <Notice text={messages.loading} />;
		case "failed":
			return state.session === null ? (
				<Notice text={messages.loadFailed} />
			) : (
				<FailedShell session={state.session} openChannels={openChannels} />
			);
		case "logged_out":
			return <LoginForm onLoggedIn={openSession} />;
		case "administering_plugins":
			return (
				<AdministeringPlugins
					session={state.session}
					openChannels={openChannels}
				/>
			);
		case "ready":
			return (
				<>
					<ReadyShell
						active={state.active}
						plugins={state.plugins}
						session={state.session}
						openChannels={openChannels}
						onLoggedOut={showLoggedOut}
						onFailed={showFailed}
					/>
					{isOnline ? null : (
						<p
							role="status"
							className="fixed inset-x-0 top-0 z-50 bg-primary px-4 py-2 text-center text-primary-foreground text-sm"
						>
							{messages.offline}
						</p>
					)}
				</>
			);
	}
}

type SessionCheck = {
	readonly isChecking: boolean;
	readonly onChecked: (session: Session | null) => void;
	readonly onFailed: () => void;
};

/**
 * Asks the instance for the session of the browser each time `isChecking`
 * turns true, and reports the session found, or null without one. An answer
 * to a check that another one replaced, or that was dropped, is not reported.
 */
function useSessionCheck({ isChecking, ...check }: SessionCheck): void {
	const [checks] = useState(latestRequest);
	const onChecked = useEffectEvent(check.onChecked);
	const onFailed = useEffectEvent(check.onFailed);
	useEffect(() => {
		if (!isChecking) return;
		const isLatest = checks.start();
		findSession().then(
			(session) => {
				if (isLatest()) onChecked(session);
			},
			(error: unknown) => {
				reportDefect(error, reportError);
				if (isLatest()) onFailed();
			},
		);
		return () => {
			checks.start();
		};
	}, [isChecking, checks]);
}

/** Runs `onOnline` each time the browser reports that it is back online. */
function useWindowOnline(onOnline: () => void): void {
	const cameOnline = useEffectEvent(onOnline);
	useEffect(() => {
		const listener = () => cameOnline();
		window.addEventListener("online", listener);
		return () => window.removeEventListener("online", listener);
	}, []);
}

function reloadShell(): void {
	window.location.reload();
}

function showInAddress(shown: ShownAddress): void {
	window.history.replaceState(
		null,
		"",
		addressShowing(new URL(window.location.href), shown),
	);
}

/**
 * Shows the workspace layout the address names and keeps the address naming
 * the workspace and the workspace layout shown; reports a layout that cannot
 * be loaded through `onFailed`. Reads its arguments once, on mount: the shell
 * mounts it anew for each session.
 */
function useWorkspaceLayout(
	session: Session,
	layouts: readonly LayoutPlugin[],
	onFailed: (session: Session) => void,
): {
	readonly state: WorkspaceLayoutState;
	readonly workspaceLayout: WorkspaceLayout;
} {
	const [state, setState] = useState<WorkspaceLayoutState>({
		kind: "loading",
	});
	const [workspaceLayout] = useState(
		() =>
			new WorkspaceLayout({
				api: {
					listWorkspaces: () => listWorkspaces(session),
					findLayout: (workspace) => findLayout(session, workspace),
					saveLayout: (workspace, layout) =>
						saveLayout(session, workspace, layout),
					listWorkspaceLayouts: (workspace) =>
						listWorkspaceLayouts(session, workspace),
					findWorkspaceLayout: (key) => findWorkspaceLayout(session, key),
					adoptWorkspaceLayout: (key) => adoptWorkspaceLayout(session, key),
					publishLayout: (workspace, name, layout) =>
						publishLayout(session, workspace, name, layout),
				},
				layouts,
				onChange: (changed) => {
					setState(changed);
					if (changed.kind === "shown" && changed.workspace !== null)
						showInAddress({
							workspace: changed.workspace,
							workspaceLayout: changed.opened?.id ?? null,
						});
					if (changed.kind === "failed") onFailed(session);
				},
				reportError,
			}),
	);
	useEffect(
		() => workspaceLayout.start(readAddress(window.location.search)),
		[workspaceLayout],
	);
	return { state, workspaceLayout };
}

/**
 * Shows the theme the user's settings name, and again each time the settings
 * dialog lists them, keeping it as the hint for the next page load; shows
 * light and drops the hint once the shell for the user closes. Returns the
 * function that shows the theme among the listed settings and drops any
 * listing still pending.
 */
function useTheme(
	session: Session,
): (settings: readonly ListedSetting[]) => void {
	const [latest] = useState(latestRequest);
	const hints = useMemo(() => themeHintsOf(window), []);
	useEffect(() => {
		const isLatest = latest.start();
		listPersonalSettings(session).then(
			(settings) => {
				if (isLatest()) showTheme(document, hints, themeOf(settings));
			},
			(error: unknown) => reportDefect(error, reportError),
		);
		return () => {
			latest.start();
			showDefaultTheme(document, hints);
		};
	}, [latest, session, hints]);
	return useCallback(
		(settings: readonly ListedSetting[]) => {
			latest.start();
			showTheme(document, hints, themeOf(settings));
		},
		[latest, hints],
	);
}

type RealtimeConnection = {
	readonly subscribe: (onChange: () => void) => () => void;
	readonly channels: () => RealtimeChannels | null;
};

/**
 * The realtime channels to the instance, opened when the first and only
 * subscriber subscribes and closed when it unsubscribes.
 */
function realtimeConnection(openChannels: OpenChannels): RealtimeConnection {
	let open: RealtimeChannels | null = null;
	return {
		subscribe: (onChange) => {
			const opened = openChannels();
			open = opened;
			onChange();
			return () => {
				opened.close();
				open = null;
			};
		},
		channels: () => open,
	};
}

/** The realtime channels to the instance while mounted, null until open. */
function useChannels(openChannels: OpenChannels): RealtimeChannels | null {
	const [connection] = useState(() => realtimeConnection(openChannels));
	return useSyncExternalStore(connection.subscribe, connection.channels);
}

function useReloadOnOtherPlugins(
	channels: RealtimeChannels | null,
	loaded: readonly ActivePlugin[],
): void {
	useEffect(
		() =>
			channels?.watchReconnects(() => {
				listActivePlugins().then(
					(active) => {
						if (!isSamePluginSet(loaded, active)) window.location.reload();
					},
					(error: unknown) => reportDefect(error, reportError),
				);
			}),
		[channels, loaded],
	);
}

function useReloadOnReconnect(channels: RealtimeChannels | null): void {
	useEffect(
		() => channels?.watchReconnects(() => window.location.reload()),
		[channels],
	);
}

function AdministeringPlugins({
	session,
	openChannels,
}: {
	readonly session: Session;
	readonly openChannels: OpenChannels;
}) {
	useTheme(session);
	const channels = useChannels(openChannels);
	return channels === null ? null : (
		<PluginAdministrationPage session={session} channels={channels} />
	);
}

function FailedShell({
	session,
	openChannels,
}: {
	readonly session: Session;
	readonly openChannels: OpenChannels;
}) {
	const messages = useMessages(SHELL_MESSAGES);
	const channels = useChannels(openChannels);
	useReloadOnReconnect(channels);
	return (
		<main className="flex min-h-screen flex-col items-center justify-center gap-2 p-4">
			<p role="status">{messages.loadFailed}</p>
			<PluginAdministrationLink session={session} />
		</main>
	);
}

function PluginAdministrationLink({ session }: { readonly session: Session }) {
	const messages = useMessages(SHELL_MESSAGES);
	return session.isInstanceAdmin ? (
		<a href={PLUGIN_ADMINISTRATION_ADDRESS} className="underline">
			{messages.openPluginAdministration}
		</a>
	) : null;
}

function ReadyShell({
	active,
	plugins,
	session,
	openChannels,
	onLoggedOut,
	onFailed,
}: {
	readonly active: readonly ActivePlugin[];
	readonly plugins: ClientPlugins;
	readonly session: Session;
	readonly openChannels: OpenChannels;
	readonly onLoggedOut: () => void;
	readonly onFailed: (session: Session) => void;
}) {
	const messages = useMessages(SHELL_MESSAGES);
	const { state, workspaceLayout } = useWorkspaceLayout(
		session,
		plugins.layouts,
		onFailed,
	);
	const showListedTheme = useTheme(session);
	const settingLabels = useMemo(
		() =>
			new Map([
				[THEME_SETTING_ID, themeSettingLabels(messages)],
				...plugins.settingLabels,
			]),
		[messages, plugins.settingLabels],
	);
	const channels = useChannels(openChannels);
	useReloadOnOtherPlugins(channels, active);
	const shownWorkspace = state.kind === "shown" ? state.workspace : null;
	const workspace = useMemo(
		() =>
			shownWorkspace === null || channels === null
				? null
				: shellWorkspaceOf(session, shownWorkspace, channels),
		[session, shownWorkspace, channels],
	);
	const arranged = useRef<LayoutApi | null>(null);
	const shell = useMemo(
		(): CommandContext => ({
			openView: (viewId) => arranged.current?.openView(viewId),
		}),
		[],
	);
	const commands = useMemo(
		(): readonly ShellCommand[] => [
			{
				id: RESET_LAYOUT_COMMAND,
				title: messages.resetLayout,
				defaultShortcut: null,
				action: { kind: "client", run: async () => workspaceLayout.reset() },
			},
			...plugins.commands,
		],
		[messages, workspaceLayout, plugins.commands],
	);
	const saveRegions = useCallback(
		(regions: ArrangedRegions) => workspaceLayout.save(regions),
		[workspaceLayout],
	);

	switch (state.kind) {
		case "loading":
		case "failed":
			return <Notice text={messages.loading} />;
		case "no_layout":
			return (
				<main className="flex min-h-screen flex-col items-center justify-center gap-2 p-4">
					<p role="status">{messages.noLayout}</p>
					<PluginAdministrationLink session={session} />
				</main>
			);
		case "shown":
			return (
				<div className="grid h-screen grid-rows-[minmax(0,1fr)_auto_auto]">
					<div className="min-h-0">
						<ShellWorkspaceProvider value={workspace}>
							<RegionContributionsProvider
								contributions={plugins.contributions}
							>
								<Suspense fallback={<Notice text={messages.loading} />}>
									<ArrangedLayout
										key={state.arrangement}
										layout={state.layout}
										views={plugins.views}
										saved={state.saved}
										session={session}
										arranged={arranged}
										onChange={saveRegions}
										onLoggedOut={onLoggedOut}
										onFailed={() => onFailed(session)}
									/>
								</Suspense>
							</RegionContributionsProvider>
						</ShellWorkspaceProvider>
					</div>
					<LayoutBar
						workspaces={state.workspaces}
						workspace={state.workspace}
						replacingPlugin={state.replacingPlugin}
						isSaveFailed={state.isSaveFailed}
						workspaceLayouts={state.workspaceLayouts}
						opened={state.opened}
						isWorkspaceLayoutMissing={state.isWorkspaceLayoutMissing}
						publication={state.publication}
						canPublish={state.canPublish}
						onSwitchWorkspace={(workspace) =>
							workspaceLayout.switchWorkspace(workspace)
						}
						onReset={() => workspaceLayout.reset()}
						onAdopt={() => workspaceLayout.adopt()}
						onPublish={(name) => workspaceLayout.publish(name)}
					/>
					<div className="flex flex-wrap items-center gap-2 border-t px-4 py-1 text-sm">
						<SettingsDialog
							session={session}
							workspace={state.workspace}
							labels={settingLabels}
							onSettingsListed={showListedTheme}
						/>
						<CommandCenter
							session={session}
							workspace={state.workspace}
							commands={commands}
							shell={shell}
						/>
						<DevPanelDialog session={session} plugins={plugins} />
						<PluginAdministrationLink session={session} />
					</div>
				</div>
			);
	}
}

function ArrangedLayout({
	layout: { component: Layout },
	views,
	saved,
	session,
	arranged,
	onChange,
	onLoggedOut,
	onFailed,
}: {
	readonly layout: LayoutPlugin;
	readonly views: readonly ShellView[];
	readonly saved: SavedRegions | null;
	readonly session: Session;
	readonly arranged: Ref<LayoutApi>;
	/** Stable across renders: a new function arranges the regions anew. */
	readonly onChange: (arranged: ArrangedRegions) => void;
	readonly onLoggedOut: () => void;
	readonly onFailed: () => void;
}) {
	const { docking, layout } = useDockingLayout({ views, saved, onChange });
	useImperativeHandle(arranged, () => layout, [layout]);
	return (
		<DockingProvider docking={docking}>
			<Layout
				views={views}
				user={session.user}
				layout={layout}
				logOut={() => {
					logOut(session).then(onLoggedOut, (error: unknown) => {
						reportDefect(error, reportError);
						onFailed();
					});
				}}
			/>
		</DockingProvider>
	);
}
