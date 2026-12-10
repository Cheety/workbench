// PostToolUse hook: formats and lints the file an agent just edited, so remaining
// Biome errors reach the agent right away instead of at `bun run check`.
// Exit 0 stays silent; exit 2 hands stderr back to the agent.

import { existsSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

const BIOME_TIMEOUT_MS = 20_000;
const EXIT_SILENT = 0;
const EXIT_FEEDBACK_TO_AGENT = 2;

// The script lives in <project>/.claude/hooks, so its location names the project
// without reading CLAUDE_PROJECT_DIR; the stdin `cwd` may be a subdirectory.
const projectDir = resolve(import.meta.dir, "..", "..");

type EditedFile = { readonly path: string; readonly cwd: string };

function findEditedFile(input: unknown): EditedFile | undefined {
	if (typeof input !== "object" || input === null) return undefined;
	if (!("cwd" in input) || typeof input.cwd !== "string") return undefined;
	if (!("tool_input" in input)) return undefined;
	const toolInput = input.tool_input;
	if (typeof toolInput !== "object" || toolInput === null) return undefined;
	if (!("file_path" in toolInput) || typeof toolInput.file_path !== "string") {
		return undefined;
	}
	return { path: toolInput.file_path, cwd: input.cwd };
}

function isInsideProject(absolutePath: string): boolean {
	const fromProject = relative(projectDir, absolutePath);
	return (
		fromProject !== "" &&
		!fromProject.startsWith("..") &&
		!isAbsolute(fromProject)
	);
}

async function checkEditedFile(): Promise<number> {
	const editedFile = findEditedFile(await Bun.stdin.json());
	if (editedFile === undefined) return EXIT_SILENT;

	const absolutePath = resolve(editedFile.cwd, editedFile.path);
	if (!isInsideProject(absolutePath) || !existsSync(absolutePath)) {
		return EXIT_SILENT;
	}

	const biome = join(projectDir, "node_modules", ".bin", "biome");
	if (!existsSync(biome)) {
		process.stderr.write(
			`biome is not installed at ${biome}; run \`bun install\` in ${projectDir}\n`,
		);
		return EXIT_FEEDBACK_TO_AGENT;
	}

	const check = Bun.spawn(
		[
			biome,
			"check",
			"--write",
			"--no-errors-on-unmatched",
			"--files-ignore-unknown=true",
			absolutePath,
		],
		{
			cwd: projectDir,
			stdout: "pipe",
			stderr: "pipe",
			timeout: BIOME_TIMEOUT_MS,
		},
	);
	const [stdout, stderr, exitCode] = await Promise.all([
		check.stdout.text(),
		check.stderr.text(),
		check.exited,
	]);
	if (exitCode === 0) return EXIT_SILENT;

	process.stderr.write(
		`biome check failed for ${relative(projectDir, absolutePath)}:\n${stdout}${stderr}`,
	);
	if (check.signalCode !== null) {
		process.stderr.write(
			`biome was stopped after ${BIOME_TIMEOUT_MS} ms (${check.signalCode})\n`,
		);
	}
	return EXIT_FEEDBACK_TO_AGENT;
}

process.exit(await checkEditedFile());
