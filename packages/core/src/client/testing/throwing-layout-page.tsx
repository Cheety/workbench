import { LocaleProvider } from "@workbench/ui";
import { createRoot } from "react-dom/client";
import {
	type LoadChunk,
	PluginChunks,
	requestChunkStatusFromInstance,
} from "../plugin-chunks.ts";
import { lazyLayout } from "../plugin-parts.tsx";

const CHUNK = "/assets/throwing-3c4d.js";

const counts = document.documentElement.dataset;
counts.reportedErrors = "0";

window.addEventListener("error", (event) => {
	event.preventDefault();
	counts.reportedErrors = String(Number(counts.reportedErrors) + 1);
});

const loadChunk: LoadChunk = (chunk) => import(chunk);

const Layout = lazyLayout(
	new PluginChunks(loadChunk, requestChunkStatusFromInstance, () =>
		window.location.reload(),
	),
	CHUNK,
);

const root = document.getElementById("root");
if (root === null) throw new Error("the page has no root");
createRoot(root).render(
	<LocaleProvider locale="en">
		<Layout
			views={[]}
			user={{ name: "alice" }}
			logOut={() => undefined}
			layout={{ Region: () => null, openView: () => undefined }}
		/>
	</LocaleProvider>,
);
