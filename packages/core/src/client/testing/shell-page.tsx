import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import {
	type LoadChunk,
	requestChunkStatusFromInstance,
} from "../plugin-chunks.ts";
import { type OpenChannels, RealtimeChannels } from "../realtime-channels.ts";
import { Shell } from "../shell.tsx";

const counts = document.documentElement.dataset;
counts.reportedErrors = "0";

window.addEventListener("error", (event) => {
	event.preventDefault();
	counts.reportedErrors = String(Number(counts.reportedErrors) + 1);
});

const loadChunk: LoadChunk = (chunk) => import(chunk);

const openChannels: OpenChannels = () =>
	new RealtimeChannels(() => ({ send: () => {}, close: () => {} }), {
		setTimer: () => () => {},
		random: () => 0,
		firstDelayMs: 1_000,
		maxDelayMs: 1_000,
	});

const root = document.getElementById("root");
if (root === null) throw new Error("the page has no root");
createRoot(root).render(
	<StrictMode>
		<Shell
			loadChunk={loadChunk}
			requestChunkStatus={requestChunkStatusFromInstance}
			openChannels={openChannels}
			locale="en"
		/>
	</StrictMode>,
);
