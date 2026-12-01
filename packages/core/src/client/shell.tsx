import type { Locale, ShellView } from "@workbench/sdk/client";
import { LocaleProvider, useMessages } from "@workbench/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	type ClientPluginLoaders,
	type ClientPlugins,
	type LayoutPlugin,
	loadClientPlugins,
} from "./client-plugins.ts";
import type {
	ArrangedRegions,
	SavedRegions,
} from "./docking/docking-layout.ts";
import { DockingProvider, useDockingLayout } from "./docking/region-dock.tsx";
import { LayoutBar } from "./layout-bar.tsx";
import { LoginForm } from "./login-form.tsx";
import { SHELL_MESSAGES } from "./messages.ts";
import {
	findSession,
	listActivePlugins,
	logOut,
	type Session,
} from "./session.ts";
import { findLayout, listWorkspaces, saveLayout } from "./workspace-api.ts";
import {
	WorkspaceLayout,
	type WorkspaceLayoutState,
} from "./workspace-layout.ts";

type ShellState =
	| { readonly kind: "checking_session" }
	| { readonly kind: "logged_out" }
	| { readonly kind: "loading_plugins"; readonly session: Session }
	| {
			readonly kind: "ready";
			readonly session: Session;
			readonly plugins: ClientPlugins;
	  }
	| { readonly kind: "failed" };

export type ShellProps = {
	readonly loaders: ClientPluginLoaders;
	readonly locale: Locale;
};

export function Shell({ loaders, locale }: ShellProps) {
	return (
		<LocaleProvider locale={locale}>
			<ShellContent loaders={loaders} locale={locale} />
		</LocaleProvider>
	);
}

function ShellContent({ loaders, locale }: ShellProps) {
	const messages = useMessages(SHELL_MESSAGES);
	const [state, setState] = useState<ShellState>({ kind: "checking_session" });

	useEffect(() => {
		findSession().then(
			(session) =>
				setState(
					session === null
						? { kind: "logged_out" }
						: { kind: "loading_plugins", session },
				),
			() => setState({ kind: "failed" }),
		);
	}, []);

	const session = state.kind === "loading_plugins" ? state.session : null;
	useEffect(() => {
		if (session === null) return;
		listActivePlugins()
			.then((active) => loadClientPlugins(loaders, active, locale))
			.then(
				(plugins) => setState({ kind: "ready", session, plugins }),
				() => setState({ kind: "failed" }),
			);
	}, [session, loaders, locale]);

	switch (state.kind) {
		case "checking_session":
		case "loading_plugins":
			return <Notice text={messages.loading} />;
		case "failed":
			return <Notice text={messages.loadFailed} />;
		case "logged_out":
			return (
				<LoginForm
					onLoggedIn={(opened) =>
						setState({ kind: "loading_plugins", session: opened })
					}
				/>
			);
		case "ready":
			return (
				<ReadyShell
					plugins={state.plugins}
					session={state.session}
					onLoggedOut={() => setState({ kind: "logged_out" })}
					onFailed={() => setState({ kind: "failed" })}
				/>
			);
	}
}

const WORKSPACE_PARAMETER = "workspace";

function workspaceInAddress(): string | null {
	return new URLSearchParams(window.location.search).get(WORKSPACE_PARAMETER);
}

function showWorkspaceInAddress(workspace: string): void {
	const address = new URL(window.location.href);
	address.searchParams.set(WORKSPACE_PARAMETER, workspace);
	window.history.replaceState(null, "", address);
}

function useWorkspaceLayout(
	session: Session,
	layouts: readonly LayoutPlugin[],
): {
	readonly state: WorkspaceLayoutState;
	readonly workspaceLayout: WorkspaceLayout;
} {
	const [state, setState] = useState<WorkspaceLayoutState>({
		kind: "loading",
	});
	const workspaceLayout = useMemo(
		() =>
			new WorkspaceLayout({
				api: {
					listWorkspaces: () => listWorkspaces(session),
					findLayout: (workspace) => findLayout(session, workspace),
					saveLayout: (workspace, layout) =>
						saveLayout(session, workspace, layout),
				},
				layouts,
				onChange: setState,
			}),
		[session, layouts],
	);
	useEffect(
		() => workspaceLayout.start(workspaceInAddress()),
		[workspaceLayout],
	);
	const workspace = state.kind === "shown" ? state.workspace : null;
	useEffect(() => {
		if (workspace !== null) showWorkspaceInAddress(workspace);
	}, [workspace]);
	return { state, workspaceLayout };
}

function ReadyShell({
	plugins,
	session,
	onLoggedOut,
	onFailed,
}: {
	readonly plugins: ClientPlugins;
	readonly session: Session;
	readonly onLoggedOut: () => void;
	readonly onFailed: () => void;
}) {
	const messages = useMessages(SHELL_MESSAGES);
	const { state, workspaceLayout } = useWorkspaceLayout(
		session,
		plugins.layouts,
	);
	const isFailed = state.kind === "failed";
	useEffect(() => {
		if (isFailed) onFailed();
	}, [isFailed, onFailed]);

	switch (state.kind) {
		case "loading":
		case "failed":
			return <Notice text={messages.loading} />;
		case "no_layout":
			return <Notice text={messages.noLayout} />;
		case "shown":
			return (
				<div className="grid h-screen grid-rows-[minmax(0,1fr)_auto]">
					<div className="min-h-0">
						<ArrangedLayout
							key={state.arrangement}
							layout={state.layout}
							views={plugins.views}
							saved={state.saved}
							session={session}
							onChange={(regions) => workspaceLayout.save(regions)}
							onLoggedOut={onLoggedOut}
							onFailed={onFailed}
						/>
					</div>
					<LayoutBar
						workspaces={state.workspaces}
						workspace={state.workspace}
						replacingPlugin={state.replacingPlugin}
						isSaveFailed={state.isSaveFailed}
						onSwitchWorkspace={(workspace) =>
							workspaceLayout.switchWorkspace(workspace)
						}
						onReset={() => workspaceLayout.reset()}
					/>
				</div>
			);
	}
}

function ArrangedLayout({
	layout: { component: Layout },
	views,
	saved,
	session,
	onChange,
	onLoggedOut,
	onFailed,
}: {
	readonly layout: LayoutPlugin;
	readonly views: readonly ShellView[];
	readonly saved: SavedRegions | null;
	readonly session: Session;
	readonly onChange: (arranged: ArrangedRegions) => void;
	readonly onLoggedOut: () => void;
	readonly onFailed: () => void;
}) {
	const latestOnChange = useRef(onChange);
	latestOnChange.current = onChange;
	const reportChange = useCallback(
		(arranged: ArrangedRegions) => latestOnChange.current(arranged),
		[],
	);
	const { docking, layout } = useDockingLayout({
		views,
		saved,
		onChange: reportChange,
	});
	return (
		<DockingProvider docking={docking}>
			<Layout
				views={views}
				user={session.user}
				layout={layout}
				logOut={() => {
					logOut(session).then(onLoggedOut, onFailed);
				}}
			/>
		</DockingProvider>
	);
}

function Notice({ text }: { readonly text: string }) {
	return (
		<main className="flex min-h-screen items-center justify-center p-4">
			<p role="status">{text}</p>
		</main>
	);
}
