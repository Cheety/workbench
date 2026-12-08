import type { Page } from "playwright";
import { z } from "zod";

const ACTIVE_PLUGINS = /\/api\/plugins$/;

const CHUNK_OF_AN_EARLIER_RELEASE =
	"/plugins/0000000000000000/index-earlier.js";

const activePluginsSchema = z.looseObject({
	plugins: z.array(
		z.looseObject({
			name: z.string(),
			client: z.looseObject({ chunk: z.string() }).optional(),
		}),
	),
});

type ActivePlugins = z.infer<typeof activePluginsSchema>;

function withChunkOfAnEarlierRelease(
	active: ActivePlugins,
	plugin: string,
): ActivePlugins {
	return {
		...active,
		plugins: active.plugins.map((listed) =>
			listed.name === plugin && listed.client !== undefined
				? {
						...listed,
						client: { ...listed.client, chunk: CHUNK_OF_AN_EARLIER_RELEASE },
					}
				: listed,
		),
	};
}

/**
 * Lets `page` know the active plugins as a tab still open from an earlier release does:
 * `plugin` with a chunk the instance no longer serves. The returned function ends that,
 * so the next load of the page sees the plugins of the instance again.
 */
export async function knowChunkOfAnEarlierRelease(
	page: Page,
	plugin: string,
): Promise<() => Promise<void>> {
	await page.route(ACTIVE_PLUGINS, async (route) => {
		const response = await route.fetch();
		await route.fulfill({
			response,
			json: withChunkOfAnEarlierRelease(
				activePluginsSchema.parse(await response.json()),
				plugin,
			),
		});
	});
	return () => page.unroute(ACTIVE_PLUGINS);
}
