import type { LayoutProps } from "@workbench/sdk/client";
import { Button, SkipLink, useMessages } from "@workbench/ui";
import { useState } from "react";
import { MESSAGES } from "./messages.ts";

const MAIN_AREA_ID = "main-area";

/**
 * The regions of the default layout: topbar, navigation, main area, right
 * sidebar and status bar, each a landmark. The navigation lists the views;
 * the main area shows the chosen one, at first the first view.
 */
export function DefaultLayout({ views, user, logOut }: LayoutProps) {
	const messages = useMessages(MESSAGES);
	const [chosenId, setChosenId] = useState(views[0]?.id);
	const chosen = views.find((view) => view.id === chosenId) ?? views[0];
	const ChosenView = chosen?.component;

	return (
		<div className="grid min-h-screen grid-rows-[auto_1fr_auto]">
			<SkipLink href={`#${MAIN_AREA_ID}`}>{messages.skipToMain}</SkipLink>
			<header className="flex items-center justify-between gap-4 border-b px-4 py-2">
				<p className="font-semibold">{messages.productName}</p>
				<Button variant="outline" size="sm" onClick={logOut}>
					{messages.logOut}
				</Button>
			</header>
			<div className="grid grid-cols-1 md:grid-cols-[14rem_1fr_16rem]">
				<nav
					aria-label={messages.navigation}
					className="border-b p-2 md:border-r md:border-b-0"
				>
					<ul className="grid gap-1">
						{views.map((view) => (
							<li key={view.id}>
								<Button
									variant="ghost"
									className="w-full justify-start"
									aria-current={view.id === chosen?.id ? "page" : undefined}
									onClick={() => setChosenId(view.id)}
								>
									{view.title}
								</Button>
							</li>
						))}
					</ul>
				</nav>
				<main id={MAIN_AREA_ID} tabIndex={-1} className="p-4">
					{ChosenView === undefined ? (
						<p>{messages.noViews}</p>
					) : (
						<ChosenView />
					)}
				</main>
				<aside
					aria-label={messages.sidebar}
					className="border-t p-4 md:border-t-0 md:border-l"
				>
					<h2 className="font-semibold">{messages.sidebar}</h2>
					<p className="text-muted-foreground text-sm">
						{messages.sidebarEmpty}
					</p>
				</aside>
			</div>
			<footer className="border-t px-4 py-1 text-sm">
				<p>
					{messages.signedInAs} <span className="font-medium">{user.name}</span>
				</p>
			</footer>
		</div>
	);
}
