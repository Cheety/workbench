import { defineClientPlugin } from "@workbench/sdk/client";
import catalog from "./catalog.ts";

export const GalleryTiles = () => <p>The tiles</p>;

export default defineClientPlugin(catalog, {
	views: { tiles: GalleryTiles },
	commands: { createTile: { run: ({ openView }) => openView("tiles") } },
});
