import { join } from "node:path";
import { isInstalledDependency, SOURCE_EXTENSIONS } from "./source-files.ts";

/** A line of a file, relative to the packages directory, that silences a Biome rule. */
export type Suppression = { readonly file: string; readonly line: number };

// Besides the source files Biome checks styles, JSON and HTML, each of which
// can carry a suppression comment. Tests are searched too: a suppression there
// would silence the rules that keep a test from being skipped or focused.
const CHECKED_FILES = new Bun.Glob(
	`**/*.{${[...SOURCE_EXTENSIONS, "css", "json", "jsonc", "html"].join(",")}}`,
);

// Covers the plain marker and its -all, -start and -end forms.
const MARKER = "biome-ignore";

// Biome takes a comment as a suppression when its text starts with the marker:
// after `//`, `/*`, `/**`, `<!--`, or the leading `*` of a line inside a block
// comment. The marker elsewhere, in a string or in the middle of a sentence,
// silences nothing and is not found, so the fixtures of the tests can name it.
const SUPPRESSION = new RegExp(
	String.raw`(?:\/\/|\/\*|<!--|^\s*\*)[\s*]*${MARKER}`,
);

/**
 * Finds every line of a source, style, JSON or HTML file under
 * `packagesDirectory` with a comment that suppresses a Biome rule, sorted by
 * file and line. Tests are searched, installed dependencies are not.
 */
export async function findSuppressions(
	packagesDirectory: string,
): Promise<readonly Suppression[]> {
	const suppressions: Suppression[] = [];
	for await (const file of CHECKED_FILES.scan(packagesDirectory)) {
		if (isInstalledDependency(file)) continue;
		const text = await Bun.file(join(packagesDirectory, file)).text();
		text.split("\n").forEach((line, index) => {
			if (SUPPRESSION.test(line)) suppressions.push({ file, line: index + 1 });
		});
	}
	return suppressions.sort(
		(a, b) => a.file.localeCompare(b.file) || a.line - b.line,
	);
}

/** Names the file and line of a suppression and the way to pass the rule instead. */
export function describeSuppression({ file, line }: Suppression): string {
	return `${file}:${line} silences a Biome rule: fix the code so that the rule passes; if the rule itself is wrong, change it in biome.json in a commit of its own after asking (docs/coding_standards.md)`;
}
