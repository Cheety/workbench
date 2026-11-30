import { defineClientPlugin } from "@workbench/sdk/client";
import { DefaultLayout } from "./default-layout.tsx";
import { MESSAGES } from "./messages.ts";

export default defineClientPlugin({
	messages: MESSAGES,
	layout: DefaultLayout,
});
