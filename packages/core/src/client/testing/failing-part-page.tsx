import type { LayoutProps } from "@workbench/sdk/client";
import { LocaleProvider } from "@workbench/ui";
import { type ComponentType, useState } from "react";
import { createRoot } from "react-dom/client";
import { clientCatalogSchema } from "../client-catalog.ts";
import { clientPluginsOf } from "../client-plugins.ts";
import {
	type LoadChunk,
	PluginChunks,
	requestChunkStatusFromInstance,
} from "../plugin-chunks.ts";

const CHUNK = "/assets/failing-1a2b.js";

const counts = document.documentElement.dataset;
counts.reportedErrors = "0";

window.addEventListener("error", (event) => {
	event.preventDefault();
	counts.reportedErrors = String(Number(counts.reportedErrors) + 1);
});

const loadChunk: LoadChunk = (chunk) => import(chunk);

const plugins = clientPluginsOf(
	[
		{
			name: "acme/failing",
			client: {
				catalog: clientCatalogSchema.parse({
					messages: { en: { overview: "Overview" }, de: {} },
					views: [{ id: "overview", title: "overview", regions: ["main"] }],
					contributions: [{ id: "count", region: "main", place: "toolbar" }],
					layout: true,
				}),
				chunk: CHUNK,
				stylesheet: "/assets/failing-1a2b.css",
			},
		},
	],
	new PluginChunks(loadChunk, requestChunkStatusFromInstance, () =>
		window.location.reload(),
	),
	"en",
);

const LAYOUT_PROPS: LayoutProps = {
	views: plugins.views,
	user: { name: "alice" },
	logOut: () => {},
	layout: { Region: () => null, openView: () => {} },
};

/** The part of the plugin that `?part=` names: `view` (the default), `contribution` or `layout`. */
function partOf(search: string): ComponentType {
	const part = new URLSearchParams(search).get("part") ?? "view";
	const [view] = plugins.views;
	const [contribution] = plugins.contributions;
	const [layout] = plugins.layouts;
	if (part === "view" && view !== undefined) return view.component;
	if (part === "contribution" && contribution !== undefined)
		return contribution.component;
	if (part === "layout" && layout !== undefined) {
		const Layout = layout.component;
		return () => <Layout {...LAYOUT_PROPS} />;
	}
	throw new Error(`the page has no part "${part}"`);
}

const Part = partOf(window.location.search);

function Page() {
	const [renders, setRenders] = useState(0);
	const [mounts, setMounts] = useState(0);
	return (
		<LocaleProvider locale="en">
			<button type="button" onClick={() => setRenders(renders + 1)}>
				Render again
			</button>
			<button type="button" onClick={() => setMounts(mounts + 1)}>
				Mount again
			</button>
			<section key={mounts} data-renders={renders}>
				<Part />
			</section>
		</LocaleProvider>
	);
}

const root = document.getElementById("root");
if (root === null) throw new Error("the page has no root");
createRoot(root).render(<Page />);
