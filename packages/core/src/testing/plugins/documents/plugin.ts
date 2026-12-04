import { definePlugin } from "@workbench/sdk";
import { documentCreated, documentTemplates } from "./contract.ts";

export default definePlugin({
	manifest: { name: "acme/documents" },
	events: [documentCreated],
	extensionPoints: [documentTemplates],
});
