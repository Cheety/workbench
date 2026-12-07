import type { ActivePlugin } from "./client-plugins.ts";

export class PluginStylesheets {
	readonly #document: Document;
	readonly #byChunk = new Map<string, string>();
	readonly #links = new Map<string, Promise<void>>();

	constructor(document: Document) {
		this.#document = document;
	}

	offer(active: readonly ActivePlugin[]): void {
		for (const { client } of active)
			if (client !== null) this.#byChunk.set(client.chunk, client.stylesheet);
	}

	linkFor(chunk: string): Promise<void> {
		const stylesheet = this.#byChunk.get(chunk);
		if (stylesheet === undefined) return Promise.resolve();
		const linked = this.#links.get(stylesheet);
		if (linked !== undefined) return linked;
		const link = this.#document.createElement("link");
		link.rel = "stylesheet";
		link.href = stylesheet;
		const loaded = new Promise<void>((resolve) => {
			link.addEventListener("load", () => resolve());
			link.addEventListener("error", () => resolve());
		});
		this.#document.head.append(link);
		this.#links.set(stylesheet, loaded);
		return loaded;
	}
}
