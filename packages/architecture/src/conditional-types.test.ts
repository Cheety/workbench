import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	CONDITIONAL_TYPE_OWNERS,
	describeConditionalType,
	findConditionalTypes,
} from "./conditional-types.ts";

const OWNERS = ["sdk"];

const temporaryDirectories: string[] = [];

afterAll(async () => {
	await Promise.all(
		temporaryDirectories.map((directory) =>
			rm(directory, { recursive: true, force: true }),
		),
	);
});

async function packagesDirectoryWith(
	files: Readonly<Record<string, string>>,
): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "workbench-architecture-"));
	temporaryDirectories.push(directory);
	for (const [path, content] of Object.entries(files)) {
		await mkdir(dirname(join(directory, path)), { recursive: true });
		await writeFile(join(directory, path), content);
	}
	return directory;
}

describe("conditional types", () => {
	test.each([
		["type Name<T> = T extends string ? T : never;"],
		["type Name<T> = T extends string?T:never;"],
		['type Kind<T> = T extends "note" ? Note : Task;'],
		["type Value<T> = T extends { readonly value: number } ? T : never;"],
		["type Item<T> = T extends readonly unknown[] ? T[number] : T;"],
		["type Out<T> = T extends (input: string) => number ? T : never;"],
		["type Out<T> = T extends Map<string, () => void> ? T : never;"],
		["type One<T> = [T] extends [never] ? true : false;"],
		["type Key<T, K> = T[K & keyof T] extends string ? K : never;"],
		["type Item<T> = T extends Array<infer Element> ? Element : T;"],
		["function load<T>(key: T): T extends string ? Note : Task {}"],
		["const load = <T,>(key: T): T extends string ? Note : Task => find(key);"],
		["type Keys<T> = { [K in keyof T]: T[K] extends string ? K : never };"],
	])("are found outside their owners: %s", async (source) => {
		const packages = await packagesDirectoryWith({
			"core/src/jobs.ts": `// jobs\n${source}\n`,
		});

		expect(await findConditionalTypes(packages, OWNERS)).toEqual([
			{ file: "core/src/jobs.ts", line: 2 },
		]);
	});

	test("are found on the line of extends when their branches follow on the next lines", async () => {
		const packages = await packagesDirectoryWith({
			"core/src/jobs.ts": [
				"type Layout<C> =",
				"\tC extends { readonly layout: string }",
				"\t\t? { readonly layout: Component }",
				"\t\t: { readonly layout?: never };",
			].join("\n"),
		});

		expect(await findConditionalTypes(packages, OWNERS)).toEqual([
			{ file: "core/src/jobs.ts", line: 2 },
		]);
	});

	test("are found once per line, with the line of each nested condition and each infer", async () => {
		const packages = await packagesDirectoryWith({
			"core/src/jobs.ts": [
				"type Head<T> = T extends string ? 1 : T extends number ? 2 : 3;",
				"type Tail<T> = T extends readonly [",
				"\tunknown,",
				"\t...infer Rest extends readonly string[],",
				"]",
				"\t? Rest",
				"\t: never;",
			].join("\n"),
		});

		expect(await findConditionalTypes(packages, OWNERS)).toEqual([
			{ file: "core/src/jobs.ts", line: 1 },
			{ file: "core/src/jobs.ts", line: 2 },
			{ file: "core/src/jobs.ts", line: 4 },
		]);
	});

	test.each([
		["core/src/jobs.test.ts"],
		["core/src/client/board.tsx"],
		["build/src/release/pack.mts"],
	])("are found in %s", async (file) => {
		const packages = await packagesDirectoryWith({
			[file]: "type Name<T> = T extends string ? T : never;",
		});

		expect(await findConditionalTypes(packages, OWNERS)).toEqual([
			{ file, line: 1 },
		]);
	});

	test.each([
		["function first<Item extends string>(items?: Item[]) {}"],
		["function pick<Row extends { readonly id?: string }>(row: Row) {}"],
		["const open = <Refusal extends string = never>(at?: Date) => at ? 1 : 2;"],
		["type Steps<Plugins extends Pick<Started, 'active'>> = { a?: Plugins };"],
		["function both<A extends string, B extends A>(a: A, b?: B) {}"],
		["class Queue extends Base { size = this.items ? 1 : 0; }"],
		["class Queue<T> extends Base<T> { peek(at?: number) {} }"],
		["class Queue<T extends () => void> extends Base<T> { a = b ? 1 : 2; }"],
		["const Queue = class extends Base { a = b ? 1 : 2; };"],
		["interface Row extends Keyed { readonly name?: string }"],
		["interface Row<T> extends Keyed<T>, Named { readonly name?: string }"],
		["type Row = z.infer<typeof row>;"],
		["const row: z.infer<typeof schema> | undefined = ok ? value : undefined;"],
		["const label = isOpen ? t.open : t.closed;"],
		["// T extends string ? T : never is a conditional type; we infer nothing"],
		["/* a type that extends another ? never : here */"],
		['const hint = "T extends string ? T : never";'],
		["const hint = 'we infer Element from the list';"],
		["const hint = `T extends string ? T : never, infer Element`;"],
		["const pattern = /extends ['\"`] ? a : b/;"],
		["const half = total / 2; const rest = total / 3; // extends x ? 1 : 2"],
	])("are not found in other code: %s", async (source) => {
		const packages = await packagesDirectoryWith({
			"core/src/jobs.ts": source,
		});

		expect(await findConditionalTypes(packages, OWNERS)).toEqual([]);
	});

	test("are found in the expression of a template literal, not in its text", async () => {
		const packages = await packagesDirectoryWith({
			"core/src/jobs.ts": [
				"const text = `T extends string ? a : b ${",
				"\tlabel<T extends string ? 1 : 2>(`infer Nothing`)",
				"} infer Element`;",
			].join("\n"),
		});

		expect(await findConditionalTypes(packages, OWNERS)).toEqual([
			{ file: "core/src/jobs.ts", line: 2 },
		]);
	});

	test("are not found in the packages that own them", async () => {
		const packages = await packagesDirectoryWith({
			"sdk/src/operation.ts": "type Name<T> = T extends string ? T : never;",
			"sdk-extras/src/operation.ts":
				"type Name<T> = T extends string ? T : never;",
		});

		expect(await findConditionalTypes(packages, OWNERS)).toEqual([
			{ file: "sdk-extras/src/operation.ts", line: 1 },
		]);
	});

	test("are not looked for in installed dependencies", async () => {
		const packages = await packagesDirectoryWith({
			"core/node_modules/zod/index.d.ts":
				"type Name<T> = T extends string ? T : never;",
		});

		expect(await findConditionalTypes(packages, OWNERS)).toEqual([]);
	});

	test("are sorted by file and line", async () => {
		const conditional = "type Name<T> = T extends string ? T : never;";
		const packages = await packagesDirectoryWith({
			"ui/src/button.tsx": conditional,
			"core/src/jobs.ts": `${conditional}\nconst a = 1;\n${conditional}`,
		});

		expect(await findConditionalTypes(packages, OWNERS)).toEqual([
			{ file: "core/src/jobs.ts", line: 1 },
			{ file: "core/src/jobs.ts", line: 3 },
			{ file: "ui/src/button.tsx", line: 1 },
		]);
	});

	test("are described with their place and the way to write the type instead", () => {
		expect(describeConditionalType({ file: "core/src/jobs.ts", line: 4 })).toBe(
			"core/src/jobs.ts:4 computes a type with a conditional type or infer: write the type out, as a union, a lookup in a mapped type or an overload; only packages/sdk computes types, to derive what it demands of a plugin from the plugin's definition",
		);
	});
});

describe("the packages of this repository", () => {
	const packages = join(import.meta.dir, "..", "..");

	test("include the SDK, whose conditional types are found", async () => {
		expect(await findConditionalTypes(packages, [])).toContainEqual({
			file: "sdk/src/client/index.ts",
			line: expect.any(Number),
		});
	});

	test("compute types with conditional types and infer only in the SDK", async () => {
		expect(
			(await findConditionalTypes(packages, CONDITIONAL_TYPE_OWNERS)).map(
				describeConditionalType,
			),
		).toEqual([]);
	});
});
