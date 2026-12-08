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

const OK = 200;

const NOT_FOUND = 404;

function chunksAnswering(...answers: (() => Promise<unknown>)[]) {
	return chunksWithStatus(OK, ...answers);
}

function chunksWithStatus(
	status: number | Error,
	...answers: (() => Promise<unknown>)[]
) {
	const requested: string[] = [];
	let loads = 0;
	const chunks = new PluginChunks(
		(chunk) => {
			requested.push(chunk);
			const answer = answers[loads];
			loads += 1;
			return answer === undefined
				? Promise.reject(new Error(`no answer for load ${loads}`))
				: answer();
		},
		(chunk) => {
			requested.push(`status of ${chunk}`);
			return status instanceof Error
				? Promise.reject(status)
				: Promise.resolve(status);
		},
		() => {},
	);
	return { chunks, requested };
}

const exporting = (code: unknown) => () => Promise.resolve({ default: code });

const FETCH_FAILURE = new TypeError("failed to fetch");

const failing = () => Promise.reject(FETCH_FAILURE);

const BUG = new ReferenceError("notes is not defined");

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
			requested: [CHUNK, `status of ${CHUNK}`, CHUNK],
		});
	});

	test("keeps a loaded chunk when asked to forget a failure", async () => {
		const { chunks, requested } = chunksAnswering(exporting(NOTES));

		await chunks.load(CHUNK);
		chunks.forgetFailure(CHUNK);
		await chunks.load(CHUNK);

		expect(requested).toEqual([CHUNK]);
	});

	test("reports a chunk the instance no longer has as missing", async () => {
		const { chunks, requested } = chunksWithStatus(NOT_FOUND, failing);

		const loaded = await chunks.load(CHUNK);

		expect({ loaded, requested }).toEqual({
			loaded: { kind: "missing", error: FETCH_FAILURE },
			requested: [CHUNK, `status of ${CHUNK}`],
		});
	});

	test.each([
		["the instance still has the chunk", OK, failing, FETCH_FAILURE],
		["the network fails", FETCH_FAILURE, failing, FETCH_FAILURE],
		[
			"the status check is aborted",
			new DOMException("the request was aborted", "AbortError"),
			failing,
			FETCH_FAILURE,
		],
		[
			"the status check fails otherwise",
			new Error("the status check failed"),
			failing,
			FETCH_FAILURE,
		],
		["the code of the chunk throws", OK, () => Promise.reject(BUG), BUG],
	])(
		"reports the chunk as failed, not missing, when %s",
		async (_case, status, answer, error) => {
			const { chunks } = chunksWithStatus(status, answer);

			const loaded = await chunks.load(CHUNK);

			expect(loaded).toEqual({ kind: "failed", error });
		},
	);

	test("requests a missing chunk again once its failure is forgotten", async () => {
		const { chunks, requested } = chunksWithStatus(
			NOT_FOUND,
			failing,
			exporting(NOTES),
		);

		const first = await chunks.load(CHUNK);
		chunks.forgetFailure(CHUNK);
		const second = await chunks.load(CHUNK);

		expect({ kinds: [first.kind, second.kind], requested }).toEqual({
			kinds: ["missing", "loaded"],
			requested: [CHUNK, `status of ${CHUNK}`, CHUNK],
		});
	});
});
