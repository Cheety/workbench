import { LocaleProvider } from "@workbench/ui";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { PluginChunks } from "../plugin-chunks.ts";
import { lazyPart } from "../plugin-parts.tsx";

/**
 * A page with one view whose chunk never loads, for a browser test. It counts
 * the requests for the chunk and the reported errors in data attributes of
 * the document, and offers to render the view again or to mount it anew.
 */
const CHUNK = "/assets/failing-1a2b.js";

const counts = document.documentElement.dataset;
counts.chunkRequests = "0";
counts.reportedErrors = "0";

window.addEventListener("error", (event) => {
	event.preventDefault();
	counts.reportedErrors = String(Number(counts.reportedErrors) + 1);
});

const chunks = new PluginChunks(async (chunk) => {
	counts.chunkRequests = String(Number(counts.chunkRequests) + 1);
	throw new TypeError(`failed to fetch ${chunk}`);
});

const View = lazyPart(chunks, CHUNK, {
	id: "overview",
	of: (code) => code.views.overview,
});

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
