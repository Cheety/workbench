import type { LayoutProps } from "@workbench/sdk/client";
import { Button, SkipLink, useMessages } from "@workbench/ui";
import catalog from "./catalog.ts";

const MAIN_AREA_ID = "main-area";

export function DefaultLayout({ views, user, logOut, layout }: LayoutProps) {
	const messages = useMessages(catalog.messages);
	const { Region } = layout;

	return (
		<div className="grid h-full grid-rows-[auto_minmax(0,1fr)_auto]">
			<SkipLink href={`#${MAIN_AREA_ID}`}>{messages.skipToMain}</SkipLink>
			<header className="flex items-center gap-4 border-b px-4 py-2">
				<p className="font-semibold">{messages.productName}</p>
				<div className="h-20 min-w-0 flex-1">
					<Region region="topbar" />
				</div>
				<Button variant="outline" size="sm" onClick={logOut}>
					{messages.logOut}
				</Button>
			</header>
			<div className="grid min-h-0 grid-rows-[minmax(10rem,1fr)_minmax(20rem,2fr)_minmax(10rem,1fr)] md:grid-cols-[14rem_minmax(0,1fr)_16rem] md:grid-rows-none">
				<nav
					aria-label={messages.navigation}
					className="flex min-h-0 flex-col gap-2 overflow-y-auto border-b md:border-r md:border-b-0"
				>
					<h2 className="px-2 pt-2 font-semibold text-sm">{messages.views}</h2>
					{views.length === 0 ? (
						<p className="px-2 text-sm">{messages.noViews}</p>
					) : (
						<ul className="grid grid-cols-[minmax(0,1fr)] gap-1 px-2">
							{views.map((view) => (
								<li key={view.id}>
									<Button
										variant="ghost"
										size="sm"
										className="h-auto min-h-8 w-full justify-start whitespace-normal text-left"
										onClick={() => layout.openView(view.id)}
									>
										{messages.openView.replace("{view}", () => view.title)}
									</Button>
								</li>
							))}
						</ul>
					)}
					<div className="min-h-0 flex-1">
						<Region region="navigation" />
					</div>
				</nav>
				<main id={MAIN_AREA_ID} tabIndex={-1} className="min-h-0 min-w-0">
					<Region region="main" />
				</main>
				<aside
					aria-label={messages.sidebar}
					className="min-h-0 border-t md:border-t-0 md:border-l"
				>
					<Region region="sidebar" />
				</aside>
			</div>
			<footer className="flex items-center gap-4 border-t px-4 py-1 text-sm">
				<div className="h-20 min-w-0 flex-1">
					<Region region="statusBar" />
				</div>
				<p className="min-w-0 wrap-anywhere">
					{messages.signedInAs} <span className="font-medium">{user.name}</span>
				</p>
			</footer>
		</div>
	);
}
