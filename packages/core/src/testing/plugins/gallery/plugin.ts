import { contribute, defineOverride, definePlugin } from "@workbench/sdk";
import { documentTemplates } from "../documents/contract.ts";

export default definePlugin({
	manifest: { name: "acme/gallery" },
	contributions: [contribute(documentTemplates, { key: "tiles" })],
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
