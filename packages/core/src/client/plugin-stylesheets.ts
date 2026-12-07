import type { ActivePlugin } from "./client-plugins.ts";

/**
 * The stylesheets of the active plugins. A plugin's stylesheet holds the
 * utility classes of its own code, which the stylesheet of the shell does not
 * know. It is linked only when the shell loads the plugin's chunk, so that the
 * start of the shell makes no request per active plugin.
 */
export class PluginStylesheets {
	readonly #document: Document;
	readonly #byChunk = new Map<string, string>();
	readonly #links = new Map<string, Promise<void>>();

	constructor(document: Document) {
		this.#document = document;
	}

	/** Remembers the stylesheet of each active plugin with a client part. */
	offer(active: readonly ActivePlugin[]): void {
		for (const { client } of active)
			if (client !== null) this.#byChunk.set(client.chunk, client.stylesheet);
	}

	/**
	 * Links the stylesheet of the plugin with this chunk into the page, at most
	 * once, and settles when it has loaded or failed to; a view without its
	 * styles still works, so a failure does not reject.
	 */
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
