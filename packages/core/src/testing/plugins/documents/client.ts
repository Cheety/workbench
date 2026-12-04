import { defineClientPlugin } from "@workbench/sdk/client";

export const DocumentList = () => null;

export default defineClientPlugin({
	messages: {
		en: { list: "Documents", createDocument: "Create a document" },
		de: { list: "Dokumente", createDocument: "Dokument anlegen" },
	},
	views: [
		{ id: "list", title: "list", component: DocumentList, regions: ["main"] },
	],
	commands: [
		{
			kind: "client",
			id: "createDocument",
			title: "createDocument",
			run: ({ openView }) => openView("list"),
		},
	],
});
