import { defineClientPlugin } from "@workbench/sdk/client";
import catalog from "./catalog.ts";
import { DefaultLayout } from "./default-layout.tsx";

export default defineClientPlugin(catalog, { layout: DefaultLayout });
