import { defineClientCatalog, type Translations } from "@workbench/sdk/client";
import de from "./messages/de.json";
import en from "./messages/en.json";

export default defineClientCatalog({
	messages: { en, de } satisfies Translations<typeof en>,
	layout: true,
});
