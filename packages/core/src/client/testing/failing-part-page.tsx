import { LocaleProvider } from "@workbench/ui";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import {
	type LoadChunk,
	PluginChunks,
	requestChunkStatusFromInstance,
} from "../plugin-chunks.ts";
import { lazyPart } from "../plugin-parts.tsx";

const CHUNK = "/assets/failing-1a2b.js";

const counts = document.documentElement.dataset;
counts.reportedErrors = "0";

window.addEventListener("error", (event) => {
	event.preventDefault();
	counts.reportedErrors = String(Number(counts.reportedErrors) + 1);
});

const loadChunk: LoadChunk = (chunk) => import(chunk);

const View = lazyPart(
	new PluginChunks(loadChunk, requestChunkStatusFromInstance, () =>
		window.location.reload(),
	),
	CHUNK,
	{
		id: "overview",
		of: (code) => code.views.overview,
	},
);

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
				<View />
			</section>
		</LocaleProvider>
	);
}

const root = document.getElementById("root");
if (root === null) throw new Error("the page has no root");
createRoot(root).render(<Page />);
