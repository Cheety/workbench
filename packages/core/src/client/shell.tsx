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
import { chooseLayout, DEFAULT_LAYOUT_PLUGIN } from "./layout-choice.ts";
import { LayoutSaving } from "./layout-saving.ts";
import { LoginForm } from "./login-form.tsx";
import { SHELL_MESSAGES } from "./messages.ts";
import {
	findSession,
	listActivePlugins,
	logOut,
	type Session,
} from "./session.ts";
import {
	findLayout,
	listWorkspaces,
	type SavedLayout,
	saveLayout,
	type Workspace,
} from "./workspace-api.ts";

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

type Arrangement = {
	readonly workspace: string | null;
	readonly preferredPlugin: string | null;
	readonly saved: SavedRegions | null;
	readonly generation: number;
};

type ArrangementSaved = {
	readonly workspace: string;
	readonly layout: SavedLayout;
};

function workspaceInAddress(): string | null {
	return new URLSearchParams(window.location.search).get(WORKSPACE_PARAMETER);
}

function showWorkspaceInAddress(workspace: string): void {
	const address = new URL(window.location.href);
	address.searchParams.set(WORKSPACE_PARAMETER, workspace);
	window.history.replaceState(null, "", address);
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
	const [workspaces, setWorkspaces] = useState<readonly Workspace[]>([]);
	const [arrangement, setArrangement] = useState<Arrangement | null>(null);
	const [isSaveFailed, setSaveFailed] = useState(false);
	const requestedWorkspace = useRef<string | null>(null);
	const generation = useRef(0);
	const saving = useMemo(
		() =>
			new LayoutSaving<ArrangementSaved>(
				async ({ workspace, layout }) => {
					await saveLayout(session, workspace, layout);
					setSaveFailed(false);
				},
				() => setSaveFailed(true),
			),
		[session],
	);

	const arrange = useCallback(
		(
			workspace: string | null,
			preferredPlugin: string | null,
			saved: SavedRegions | null,
		) => {
			generation.current += 1;
			setArrangement({
				workspace,
				preferredPlugin,
				saved,
				generation: generation.current,
			});
		},
		[],
	);

	const openWorkspace = useCallback(
		(workspace: string | null) => {
			requestedWorkspace.current = workspace;
			setArrangement(null);
			if (workspace === null) {
				arrange(null, null, null);
				return;
			}
			showWorkspaceInAddress(workspace);
			findLayout(session, workspace).then((saved) => {
				if (requestedWorkspace.current !== workspace) return;
				arrange(workspace, saved?.layoutPlugin ?? null, saved?.regions ?? null);
			}, onFailed);
		},
		[session, arrange, onFailed],
	);

	useEffect(() => {
		listWorkspaces(session).then((listed) => {
			setWorkspaces(listed);
			const inAddress = workspaceInAddress();
			openWorkspace(
				(listed.find(({ id }) => id === inAddress) ?? listed[0])?.id ?? null,
			);
		}, onFailed);
	}, [session, openWorkspace, onFailed]);

	if (arrangement === null) return <Notice text={messages.loading} />;
	const chosen = chooseLayout(plugins.layouts, arrangement.preferredPlugin);
	if (chosen === null) return <Notice text={messages.noLayout} />;
	const { workspace } = arrangement;
	return (
		<div className="grid h-screen grid-rows-[minmax(0,1fr)_auto]">
			<div className="min-h-0">
				<ArrangedLayout
					key={arrangement.generation}
					layout={chosen.layout}
					views={plugins.views}
					saved={arrangement.saved}
					session={session}
					onChange={(regions) => {
						if (workspace !== null)
							saving.request({
								workspace,
								layout: { layoutPlugin: chosen.layout.plugin, regions },
							});
					}}
					onLoggedOut={onLoggedOut}
					onFailed={onFailed}
				/>
			</div>
			<LayoutBar
				workspaces={workspaces}
				workspace={workspace}
				replacingPlugin={chosen.replacesDefault ? chosen.layout.plugin : null}
				isSaveFailed={isSaveFailed}
				onSwitchWorkspace={openWorkspace}
				onReset={() => arrange(workspace, DEFAULT_LAYOUT_PLUGIN, null)}
			/>
		</div>
	);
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
