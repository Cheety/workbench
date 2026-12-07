import { describe, expect, test } from "bun:test";
import { defineClientCatalog, defineClientPlugin } from "@workbench/sdk/client";
import { InvalidClientPluginError, PluginChunks } from "./plugin-chunks.ts";

const NotesView = () => null;

const NOTES = defineClientPlugin(
	defineClientCatalog({
		messages: { en: { notes: "Notes" }, de: { notes: "Notizen" } },
		views: [{ id: "list", title: "notes", regions: ["main"] }],
	}),
	{ views: { list: NotesView } },
);

const CHUNK = "/assets/notes-1a2b.js";

function chunksAnswering(...answers: (() => Promise<unknown>)[]) {
	const requested: string[] = [];
	const chunks = new PluginChunks((chunk) => {
		requested.push(chunk);
		const answer = answers[requested.length - 1];
		return answer === undefined
			? Promise.reject(new Error(`no answer for request ${requested.length}`))
			: answer();
	});
	return { chunks, requested };
}

const exporting = (code: unknown) => () => Promise.resolve({ default: code });

const failing = () => Promise.reject(new TypeError("failed to fetch"));

describe("the chunks of the client parts", () => {
	test("requests a chunk once while it loads and keeps its code", async () => {
		const { chunks, requested } = chunksAnswering(exporting(NOTES));

		const loaded = await Promise.all([chunks.load(CHUNK), chunks.load(CHUNK)]);
		const again = await chunks.load(CHUNK);

		expect({ loaded, again, requested }).toEqual({
			loaded: [
				{ kind: "loaded", code: NOTES },
				{ kind: "loaded", code: NOTES },
			],
			again: { kind: "loaded", code: NOTES },
			requested: [CHUNK],
		});
	});

	test.each([
		["no client plugin", { views: [] }],
		["a view that is no component", { ...NOTES, views: { list: "list" } }],
		[
			"a command without code",
			{ ...NOTES, commands: { createNote: { title: "Create" } } },
		],
	])("reports a chunk that exports %s as failed", async (_case, exported) => {
		const { chunks } = chunksAnswering(exporting(exported));

		const loaded = await chunks.load(CHUNK);

		expect(
			loaded.kind === "failed" &&
				loaded.error instanceof InvalidClientPluginError,
		).toBe(true);
	});

	test("answers with the failure until it is forgotten, then requests the chunk again", async () => {
		const { chunks, requested } = chunksAnswering(failing, exporting(NOTES));

		const first = await chunks.load(CHUNK);
		const second = await chunks.load(CHUNK);
		chunks.forgetFailure(CHUNK);
		const third = await chunks.load(CHUNK);

		expect({
			kinds: [first.kind, second.kind, third.kind],
			requested,
		}).toEqual({
			kinds: ["failed", "failed", "loaded"],
			requested: [CHUNK, CHUNK],
		});
	});

	test("keeps a loaded chunk when asked to forget a failure", async () => {
		const { chunks, requested } = chunksAnswering(exporting(NOTES));

		await chunks.load(CHUNK);
		chunks.forgetFailure(CHUNK);
		await chunks.load(CHUNK);

		expect(requested).toEqual([CHUNK]);
	});
});
