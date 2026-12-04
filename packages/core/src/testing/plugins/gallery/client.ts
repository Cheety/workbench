import { defineClientPlugin } from "@workbench/sdk/client";

export const GalleryTiles = () => null;

export default defineClientPlugin({
	messages: {
		en: { tiles: "Tiles", createTile: "Create a tile" },
		de: { tiles: "Kacheln", createTile: "Kachel anlegen" },
	},
	views: [
		{ id: "tiles", title: "tiles", component: GalleryTiles, regions: ["main"] },
	],
	commands: [
		{
			kind: "client",
			id: "createTile",
			title: "createTile",
			run: ({ openView }) => openView("tiles"),
		},
	],
});
