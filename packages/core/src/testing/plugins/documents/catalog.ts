import { defineClientCatalog } from "@workbench/sdk/client";

export default defineClientCatalog({
	messages: {
		en: { list: "Documents", createDocument: "Create a document" },
		de: { list: "Dokumente", createDocument: "Dokument anlegen" },
	},
	views: [{ id: "list", title: "list", regions: ["main"] }],
	commands: [{ kind: "client", id: "createDocument", title: "createDocument" }],
});
