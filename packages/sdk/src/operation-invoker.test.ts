import { describe, expect, test } from "bun:test";
import {
	defineOperationContract,
	type JobContext,
	type Schema,
	type WorkspaceId,
} from "./index.ts";

function accepting<Value>(value: Value): Schema<Value> {
	return {
		"~standard": { version: 1, vendor: "test", validate: () => ({ value }) },
	};
}

const createNote = defineOperationContract("acme/notes", {
	name: "createNote",
	input: accepting({ title: "Plan" }),
	output: accepting({ id: "note-1" }),
});

describe("an operation contract", () => {
	test("names the operation with the plugin ID and carries its schemas", () => {
		const input = accepting({ title: "Plan" });
		const output = accepting({ id: "note-1" });

		const contract = defineOperationContract("acme/notes", {
			name: "createNote",
			input,
			output,
		});

		expect(contract).toEqual({
			operation: "acme/notes.createNote",
			input,
			output,
		});
	});

	test("gives invoke the output type of the operation", () => {
		const invoking = async (ctx: JobContext, workspace: WorkspaceId) => {
			const note = await ctx.invoke(createNote, {
				workspace,
				input: { title: "Plan" },
			});
			const id: string = note.id;
			return id;
		};

		expect(invoking).toBeFunction();
	});

	test("rejects an input that is not the one of the operation", () => {
		const invoking = (ctx: JobContext, workspace: WorkspaceId) => [
			// @ts-expect-error the input of createNote has a title
			ctx.invoke(createNote, { workspace, input: {} }),
			// @ts-expect-error the title of a note is a string
			ctx.invoke(createNote, { workspace, input: { title: 7 } }),
		];

		expect(invoking).toBeFunction();
	});

	test("leaves the output of an operation called by name unknown", () => {
		const invoking = async (ctx: JobContext, workspace: WorkspaceId) => {
			const note: unknown = await ctx.invoke("acme/notes.createNote", {
				workspace,
				input: { title: "Plan" },
			});
			// @ts-expect-error the output of an operation called by name is unknown
			const id: string = note.id;
			return id;
		};

		expect(invoking).toBeFunction();
	});
});
