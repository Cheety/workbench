import { defineEvent, defineExtensionPoint } from "@workbench/sdk";
import { z } from "zod";

export const documentTemplates = defineExtensionPoint({
	plugin: "acme/documents",
	name: "templates",
	schema: z.object({ key: z.string() }),
});

export const documentCreated = defineEvent({
	plugin: "acme/documents",
	name: "DocumentCreated",
	version: 1,
	payload: z.object({ documentId: z.string() }),
});
