import type { Locale } from "@workbench/sdk/client";
import { LocaleProvider, useMessages } from "@workbench/ui";
import { useEffect, useState } from "react";
import {
	type ClientPluginLoaders,
	type ClientPlugins,
	loadClientPlugins,
} from "./client-plugins.ts";
import { DockingProvider, useDockingLayout } from "./docking/region-dock.tsx";
import { LoginForm } from "./login-form.tsx";
import { SHELL_MESSAGES } from "./messages.ts";
import {
	findSession,
	listActivePlugins,
	logOut,
	type Session,
} from "./session.ts";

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
	const { docking, layout } = useDockingLayout(plugins.views);
	const Layout = plugins.layout;
	if (Layout === null) return <Notice text={messages.noLayout} />;
	return (
		<DockingProvider docking={docking}>
			<Layout
				views={plugins.views}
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
