import { type Catalog, defineClientPlugin } from "@workbench/sdk/client";
import { useMessages } from "@workbench/ui";
import de from "./messages/de.json";
import en from "./messages/en.json";

const MESSAGES = { en, de } satisfies Catalog<typeof en>;

function ReferenceView() {
	const messages = useMessages(MESSAGES);
	return (
		<section className="grid gap-2">
			<h1 className="font-semibold text-2xl">{messages.viewTitle}</h1>
			<p>{messages.viewDescription}</p>
		</section>
	);
}

export default defineClientPlugin({
	messages: MESSAGES,
	views: [{ id: "overview", title: "viewTitle", component: ReferenceView }],
});
