import { join } from "node:path";
import { isInstalledDependency, SOURCE_FILES } from "./source-files.ts";

/**
 * A line of a file, relative to the packages directory, with a comment that
 * switches off the type check where it may not, and what is wrong with it.
 */
export type TypeCheckDirective = {
	readonly file: string;
	readonly line: number;
	readonly problem:
		| "outside_type_test"
		| "check_skipped"
		| "expected_error_unnamed";
};

/**
 * The tests, relative to the packages directory, whose subject is what must
 * not compile. Only they may expect a type error.
 */
export const TYPE_TESTS: readonly string[] = [
	// The catalog of a client plugin is checked by the compiler alone:
	// defineClientPlugin demands the code of every ID the catalog declares, and
	// a test can show that only with a call that must not compile.
	"sdk/src/client/catalog.test.ts",
	// Capabilities are typed by their name alone: that a manifest rejects an
	// unknown or malformed name, and that a misspelt ctx.capability lookup
	// yields nothing usable, shows only in lines that must not compile.
	"sdk/src/capability.test.ts",
	// invoke takes the input type from the operation contract: that a wrong
	// input is rejected, and that a call by name stays of unknown, shows only
	// in calls that must not compile.
	"sdk/src/operation-invoker.test.ts",
];

const EXPECT_ERROR = "@ts-expect-error";

// TypeScript takes a comment as a directive when its text starts with one:
// after `//`, `///`, `/*`, or the leading `*` of a line inside a block comment.
// A directive elsewhere, in a string or in the middle of a sentence, switches
// nothing off and is not found, so the fixtures of the tests can name it. The
// text after the directive, up to the end of the comment, names the error.
const DIRECTIVE =
	/(?:\/\/|\/\*|^\s*\*)[\s*/]*(@ts-(?:expect-error|ignore|nocheck))(?![\w-])(.*)/;

const NAMED_ERROR = /[\w$]/;

type Problem = TypeCheckDirective["problem"];

function problemInTypeTest(
	directive: string,
	text: string,
): Problem | undefined {
	if (directive !== EXPECT_ERROR) return "check_skipped";
	const named = text.split("*/", 1)[0] ?? "";
	return NAMED_ERROR.test(named) ? undefined : "expected_error_unnamed";
}

function problemOutsideTypeTest(directive: string): Problem {
	return directive === EXPECT_ERROR ? "outside_type_test" : "check_skipped";
}

/**
 * Finds every line of a source file under `packagesDirectory` with a comment
 * that skips the type check (`@ts-ignore`, `@ts-nocheck`), that expects a type
 * error (`@ts-expect-error`) outside the `typeTests`, or that expects one there
 * without naming it; sorted by file and line. Tests are searched, installed
 * dependencies are not.
 */
export async function findTypeCheckDirectives(
	packagesDirectory: string,
	typeTests: readonly string[],
): Promise<readonly TypeCheckDirective[]> {
	const found: TypeCheckDirective[] = [];
	for await (const file of SOURCE_FILES.scan(packagesDirectory)) {
		if (isInstalledDependency(file)) continue;
		const problemOf = typeTests.includes(file)
			? problemInTypeTest
			: problemOutsideTypeTest;
		const source = await Bun.file(join(packagesDirectory, file)).text();
		source.split("\n").forEach((line, index) => {
			const [, directive, text] = DIRECTIVE.exec(line) ?? [];
			if (directive === undefined || text === undefined) return;
			const problem = problemOf(directive, text);
			if (problem !== undefined) found.push({ file, line: index + 1, problem });
		});
	}
	return found.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}

const REMEDIES: Readonly<Record<TypeCheckDirective["problem"], string>> = {
	outside_type_test:
		"expects a type error outside a type test: fix the types so that the line compiles, narrowing an unknown value instead of silencing the check (docs/coding_standards.md); a test of what must not compile is named in TYPE_TESTS of packages/architecture/src/type-check-directives.ts with its reason",
	check_skipped: `skips the type check: fix the types so that the line compiles; a type test asserts a compile error with ${EXPECT_ERROR} and the error it expects, which fails once the error is gone`,
	expected_error_unnamed: `expects a type error without naming it: say after ${EXPECT_ERROR} which error the line must raise, so that a reader can tell it from an accidental one`,
};

/** Names the file and line of a directive and the way to do without it. */
export function describeTypeCheckDirective({
	file,
	line,
	problem,
}: TypeCheckDirective): string {
	return `${file}:${line} ${REMEDIES[problem]}`;
}
