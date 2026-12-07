import { type Catalog, defineClientCatalog } from "@workbench/sdk/client";
import de from "./messages/de.json";
import en from "./messages/en.json";

export default defineClientCatalog({
	messages: { en, de } satisfies Catalog<typeof en>,
	layout: true,
});
