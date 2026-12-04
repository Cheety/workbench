import { defineOverride, definePlugin } from "@workbench/sdk";

export default definePlugin({
	manifest: { name: "acme/gallery" },
	overrides: [
		defineOverride({
			kind: "view",
			target: "acme/documents.list",
			replacement: "tiles",
		}),
		defineOverride({
			kind: "command",
			target: "acme/documents.createDocument",
			replacement: "createTile",
		}),
	],
});
