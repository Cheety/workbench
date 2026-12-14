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
import { DevPanelDialog } from "./dev-panel-dialog.tsx";
import type {
	ArrangedRegions,
	SavedRegions,
} from "./docking/docking-layout.ts";
import { DockingProvider, useDockingLayout } from "./docking/region-dock.tsx";
import { useHeld } from "./held-value.ts";
import { LayoutBar } from "./layout-bar.tsx";
import { Loadable } from "./loadable.ts";
import { LoginForm } from "./login-form.tsx";
import { SHELL_MESSAGES } from "./messages.ts";
import { Notice } from "./notice.tsx";
import { listOverrides, loadShellPlugins } from "./overrides.ts";
import { PluginAdministrationPage } from "./plugin-administration-page.tsx";
import {
	type LoadChunk,
	PluginChunks,
	type ReloadPage,
	type RequestChunkStatus,
} from "./plugin-chunks.ts";
import { PluginStylesheets } from "./plugin-stylesheets.ts";
import type { OpenChannels, RealtimeChannels } from "./realtime-channels.ts";
import { RegionContributionsProvider } from "./region-contributions.tsx";
import {
	listActivePlugins,
	logOut,
	reportDefect,
	type Session,
} from "./session.ts";
import { type ListedSetting, listPersonalSettings } from "./settings-api.ts";
import { SettingsDialog } from "./settings-dialog.tsx";
import {
	isPluginAdministrationAddress,
	PLUGIN_ADMINISTRATION_ADDRESS,
} from "./shell-address.ts";
import {
	showDefaultTheme,
	THEME_SETTING_ID,
	themeHintsOf,
	themeSettingLabels,
} from "./theme.ts";
import { useChannelReconnects } from "./use-channel-reconnects.ts";
import { useSessionCheck } from "./use-session-check.ts";
import { useTheme } from "./use-theme.ts";
import { useWindowOnline } from "./use-window-online.ts";
import { useWorkspaceLayout } from "./use-workspace-layout.ts";
import { shellWorkspaceOf } from "./workspace-api.ts";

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

type ShellProgress = {
	readonly checks: number;
	readonly state: ShellState;
};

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
	const [{ checks, state }, setProgress] = useState<ShellProgress>({
		checks: 1,
		state: { kind: "checking_session" },
	});
	const showState = (next: ShellState) =>
		setProgress((current) => ({ checks: current.checks, state: next }));
	const isOnline = useIsOnline();
	useWindowOnline(() =>
		setProgress((current) =>
			current.state.kind === "checking_session" ||
			current.state.kind === "failed"
				? { checks: current.checks + 1, state: { kind: "checking_session" } }
				: current,
		),
	);

	const showLoggedOut = () => {
		showDefaultTheme(document, themeHintsOf(window));
		showState({ kind: "logged_out" });
	};
	const openSession = (session: Session) => {
		if (
			session.isInstanceAdmin &&
			isPluginAdministrationAddress(window.location.search)
		) {
			showState({ kind: "administering_plugins", session });
			return;
		}
		showState({ kind: "loading_plugins", session });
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
			(plugins) => showState({ kind: "ready", session, active, plugins }),
			(error: unknown) => {
				reportDefect(error, reportError);
				showState({ kind: "failed", session });
			},
		);
	};
	const showFailed = useCallback(
		(session: Session) =>
			setProgress((current) => ({
				checks: current.checks,
				state: { kind: "failed", session },
			})),
		[],
	);
	useSessionCheck({
		check: state.kind === "checking_session" ? checks : null,
		onChecked: (session) =>
			session === null ? showLoggedOut() : openSession(session),
		onFailed: (failedCheck) =>
			setProgress((current) =>
				current.state.kind === "checking_session" &&
				current.checks === failedCheck
					? { checks: current.checks, state: { kind: "failed", session: null } }
					: current,
			),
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
						reloadPage={chunks.reloadPage}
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

function reloadShell(): void {
	window.location.reload();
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

const CONNECTIVITY_EVENTS = ["online", "offline"] as const;

function subscribeConnectivity(onChange: () => void): () => void {
	for (const type of CONNECTIVITY_EVENTS)
		window.addEventListener(type, onChange);
	return () => {
		for (const type of CONNECTIVITY_EVENTS)
			window.removeEventListener(type, onChange);
	};
}

function useIsOnline(): boolean {
	return useSyncExternalStore(subscribeConnectivity, () => navigator.onLine);
}

function useReloadOnOtherPlugins(
	channels: RealtimeChannels | null,
	loaded: readonly ActivePlugin[],
): void {
	useChannelReconnects(channels, () => {
		listActivePlugins().then(
			(active) => {
				if (!isSamePluginSet(loaded, active)) window.location.reload();
			},
			(error: unknown) => reportDefect(error, reportError),
		);
	});
}

function useReloadOnReconnect(channels: RealtimeChannels | null): void {
	useChannelReconnects(channels, () => window.location.reload());
}

/**
 * The personal settings of the session's user, loaded once for everything in
 * the shell that shows them.
 */
function usePersonalSettings(
	session: Session,
): Loadable<readonly ListedSetting[]> {
	return useHeld(
		[session],
		(session) => new Loadable(() => listPersonalSettings(session), reportError),
	);
}

function AdministeringPlugins({
	session,
	openChannels,
}: {
	readonly session: Session;
	readonly openChannels: OpenChannels;
}) {
	useTheme(usePersonalSettings(session));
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
		<a
			href={PLUGIN_ADMINISTRATION_ADDRESS}
			className="inline-flex min-h-8 items-center underline"
		>
			{messages.openPluginAdministration}
		</a>
	) : null;
}

function ReadyShell({
	active,
	plugins,
	session,
	openChannels,
	reloadPage,
	onLoggedOut,
	onFailed,
}: {
	readonly active: readonly ActivePlugin[];
	readonly plugins: ClientPlugins;
	readonly session: Session;
	readonly openChannels: OpenChannels;
	readonly reloadPage: ReloadPage;
	readonly onLoggedOut: () => void;
	readonly onFailed: (session: Session) => void;
}) {
	const messages = useMessages(SHELL_MESSAGES);
	const { state, workspaceLayout } = useWorkspaceLayout(
		session,
		plugins.layouts,
		onFailed,
	);
	const personalSettings = usePersonalSettings(session);
	useTheme(personalSettings);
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
				<div className="grid min-h-screen md:h-screen grid-cols-[minmax(0,1fr)] grid-rows-[minmax(0,1fr)_auto_auto]">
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
					<section
						aria-label={messages.shellCommandsAndSettings}
						className="flex flex-wrap items-center gap-2 border-t px-4 py-2 text-sm"
					>
						<SettingsDialog
							session={session}
							workspace={state.workspace}
							labels={settingLabels}
							personalSettings={personalSettings}
						/>
						<CommandCenter
							session={session}
							workspace={state.workspace}
							commands={commands}
							shell={shell}
							reloadPage={reloadPage}
						/>
						<DevPanelDialog session={session} plugins={plugins} />
						<PluginAdministrationLink session={session} />
					</section>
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
