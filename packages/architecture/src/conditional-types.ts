import { join, sep } from "node:path";
import { isInstalledDependency, SOURCE_FILES } from "./source-files.ts";

/** A line of a file, relative to the packages directory, that computes a type. */
export type ConditionalType = { readonly file: string; readonly line: number };

/**
 * The package directories that may compute types. The SDK derives what it
 * demands of a plugin, such as the code for every ID of its catalog, from the
 * definition the plugin wrote; everywhere else a type is written out.
 */
export const CONDITIONAL_TYPE_OWNERS: readonly string[] = ["sdk"];

// A `/` after one of these starts a regular expression, after anything else
// (a name, a number, a closing bracket) it divides. `<` and `>` are left out,
// so that the `/` of a closing JSX tag starts nothing.
const BEFORE_REGEX = new Set("(,=:[!&|?{};+-*%~^");

const OPENING = new Set("([{<");
const CLOSING = new Set(")]}>");

// `infer` as a keyword names a type variable, also after the `...` of a rest
// element; as a member (`z.infer<…>`) or as an imported name (`infer as …`) it
// is an ordinary identifier.
const INFER = /(?<![\w$]|(?<!\.\.)\.)infer\s+(?!as\s)[A-Za-z_$]/g;

const EXTENDS = /(?<![\w$.])extends(?![\w$])/g;

const HERITAGE = /^(?:class|interface)$/;

function endOfQuotedString(source: string, start: number): number {
	const quote = source[start];
	for (let index = start + 1; index < source.length; index++) {
		const character = source[index];
		if (character === "\\") index++;
		else if (character === quote) return index + 1;
		else if (character === "\n") return index;
	}
	return source.length;
}

function endOfRegex(source: string, start: number): number | undefined {
	let isInClass = false;
	for (let index = start + 1; index < source.length; index++) {
		const character = source[index];
		if (character === "\n") return undefined;
		if (character === "\\") index++;
		else if (character === "[") isInClass = true;
		else if (character === "]") isInClass = false;
		else if (character === "/" && !isInClass) return index + 1;
	}
	return undefined;
}

// The text of a template literal from `start` up to and including its closing
// backtick or the `${` that opens an expression.
function endOfTemplateText(
	source: string,
	start: number,
): { readonly end: number; readonly opensExpression: boolean } {
	for (let index = start; index < source.length; index++) {
		const character = source[index];
		if (character === "\\") index++;
		else if (character === "`")
			return { end: index + 1, opensExpression: false };
		else if (character === "$" && source[index + 1] === "{")
			return { end: index + 2, opensExpression: true };
	}
	return { end: source.length, opensExpression: false };
}

function endOfComment(source: string, start: number): number | undefined {
	if (source.startsWith("//", start)) {
		const end = source.indexOf("\n", start);
		return end === -1 ? source.length : end;
	}
	if (source.startsWith("/*", start)) {
		const end = source.indexOf("*/", start + 2);
		return end === -1 ? source.length : end + 2;
	}
	return undefined;
}

/**
 * The source with the text of every comment, string, template literal and
 * regular expression replaced by spaces, so that a search sees only code and
 * every character keeps its line. The expressions of a template literal stay.
 * JSX text is not recognised and stays as it is.
 */
function codeOf(source: string): string {
	const code: string[] = [];
	// The brace depth at which each open template expression began.
	const templateExpressions: number[] = [];
	let braceDepth = 0;
	let lastSignificant = "";
	const blank = (start: number, end: number): number => {
		code.push(source.slice(start, end).replace(/[^\n]/g, " "));
		lastSignificant = '"';
		return end;
	};
	const blankTemplateText = (start: number, from: number): number => {
		const { end, opensExpression } = endOfTemplateText(source, from);
		if (opensExpression) templateExpressions.push(braceDepth);
		blank(start, end);
		if (opensExpression) lastSignificant = "{";
		return end;
	};
	for (let index = 0; index < source.length; ) {
		const character = source.charAt(index);
		const commentEnd = endOfComment(source, index);
		if (commentEnd !== undefined) {
			const before = lastSignificant;
			index = blank(index, commentEnd);
			lastSignificant = before;
			continue;
		}
		if (character === '"' || character === "'") {
			index = blank(index, endOfQuotedString(source, index));
			continue;
		}
		if (character === "`") {
			index = blankTemplateText(index, index + 1);
			continue;
		}
		if (character === "}" && templateExpressions.at(-1) === braceDepth) {
			templateExpressions.pop();
			index = blankTemplateText(index, index + 1);
			continue;
		}
		if (
			character === "/" &&
			(lastSignificant === "" || BEFORE_REGEX.has(lastSignificant))
		) {
			const regexEnd = endOfRegex(source, index);
			if (regexEnd !== undefined) {
				index = blank(index, regexEnd);
				continue;
			}
		}
		if (character === "{") braceDepth++;
		if (character === "}") braceDepth--;
		if (character.trim() !== "") lastSignificant = character;
		code.push(character);
		index++;
	}
	return code.join("");
}

function skipSpaceBackwards(code: string, end: number): number {
	let index = end;
	while (index > 0 && code.charAt(index - 1).trim() === "") index--;
	return index;
}

function startOfWord(code: string, end: number): number {
	let index = end;
	while (index > 0 && /[\w$]/.test(code.charAt(index - 1))) index--;
	return index;
}

// The start of the type arguments that end before `end`, or `end` if none do.
function startOfTypeArguments(code: string, end: number): number {
	if (code[end - 1] !== ">") return end;
	let depth = 0;
	for (let index = end - 1; index >= 0; index--) {
		const character = code[index];
		if (character === ">" && code[index - 1] !== "=") depth++;
		else if (character === "<") depth--;
		if (depth === 0) return index;
	}
	return end;
}

// Whether the `extends` at `index` names the base of a class or interface:
// `class extends`, `class Queue extends`, `interface Row<T> extends`.
function isHeritage(code: string, index: number): boolean {
	const nameEnd = skipSpaceBackwards(
		code,
		startOfTypeArguments(code, skipSpaceBackwards(code, index)),
	);
	const nameStart = startOfWord(code, nameEnd);
	const keywordEnd = skipSpaceBackwards(code, nameStart);
	return (
		HERITAGE.test(code.slice(nameStart, nameEnd)) ||
		HERITAGE.test(code.slice(startOfWord(code, keywordEnd), keywordEnd))
	);
}

// Whether a `?` follows the type that starts at `start` before that type ends.
// A conditional type is `Check extends Type ? … : …`, so its `?` stands outside
// every bracket the type opens. The constraint of a type parameter (`<T extends
// Type>`, `<T extends Type = Default>`, `<T extends Type, U>`) ends first, at
// the bracket that closes the parameters, at `=` or at `,`.
function isFollowedByCondition(code: string, start: number): boolean {
	let depth = 0;
	for (let index = start; index < code.length; index++) {
		const character = code.charAt(index);
		const isArrow = character === ">" && code[index - 1] === "=";
		if (OPENING.has(character)) depth++;
		else if (CLOSING.has(character) && !isArrow) depth--;
		if (depth < 0) return false;
		if (depth > 0) continue;
		if (character === "?") return true;
		if (character === "," || character === ";") return false;
		if (character === "=" && code[index + 1] !== ">") return false;
	}
	return false;
}

function lineAt(text: string, index: number): number {
	return text.slice(0, index).split("\n").length;
}

function linesComputingTypes(source: string): readonly number[] {
	const code = codeOf(source);
	const lines = new Set<number>();
	for (const match of code.matchAll(INFER))
		lines.add(lineAt(code, match.index));
	for (const match of code.matchAll(EXTENDS))
		if (
			!isHeritage(code, match.index) &&
			isFollowedByCondition(code, match.index + match[0].length)
		)
			lines.add(lineAt(code, match.index));
	return [...lines];
}

/**
 * Finds every line of a source file under `packagesDirectory` that computes a
 * type, with the `extends` of a conditional type (`T extends U ? X : Y`) or
 * with `infer`, outside the package directories in `owners`; sorted by file
 * and line. Tests are searched, installed dependencies are not. The search
 * reads the text, not the syntax tree: comments, strings and regular
 * expressions are left out, JSX text is read as code.
 */
export async function findConditionalTypes(
	packagesDirectory: string,
	owners: readonly string[],
): Promise<readonly ConditionalType[]> {
	const found: ConditionalType[] = [];
	for await (const file of SOURCE_FILES.scan(packagesDirectory)) {
		if (isInstalledDependency(file)) continue;
		if (owners.includes(file.split(sep, 1)[0] ?? "")) continue;
		const source = await Bun.file(join(packagesDirectory, file)).text();
		for (const line of linesComputingTypes(source)) found.push({ file, line });
	}
	return found.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}

/** Names the file and line of a computed type and the way to write the type instead. */
export function describeConditionalType({
	file,
	line,
}: ConditionalType): string {
	return `${file}:${line} computes a type with a conditional type or infer: write the type out, as a union, a lookup in a mapped type or an overload; only packages/sdk computes types, to derive what it demands of a plugin from the plugin's definition`;
}
