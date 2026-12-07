import { defineClientPlugin } from "@workbench/sdk/client";
import catalog from "./catalog.ts";

export const DocumentList = () => <p>The documents</p>;

export default defineClientPlugin(catalog, {
	views: { list: DocumentList },
	commands: { createDocument: { run: ({ openView }) => openView("list") } },
});
