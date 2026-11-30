import type { Catalog } from "@workbench/sdk/client";
import de from "./messages/de.json";
import en from "./messages/en.json";

export const SHELL_MESSAGES = { en, de } satisfies Catalog<typeof en>;
