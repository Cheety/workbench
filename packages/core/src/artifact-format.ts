export const ARTIFACT_FORMAT = 1;

export const ARTIFACT_DESCRIPTION_FILE = "artifact.json";

export const ARTIFACT_CLIENT_DIRECTORY = "client";

export const SOURCE_FORMAT = 1;

export const SOURCE_FILE = "workbench-source.json";

export type ArtifactDescription = {
	readonly format: typeof ARTIFACT_FORMAT;
	readonly plugin: string;
	readonly version: string;
	readonly essential: boolean;
	readonly requires?: Readonly<Record<string, string>>;
	readonly server: string;
	readonly migrations: readonly string[];
	readonly client: {
		readonly entry: string;
		readonly stylesheet: string;
		readonly catalog: string;
	} | null;
};

export type WorkbenchSource = {
	readonly format: typeof SOURCE_FORMAT;
	readonly publisher: string;
	readonly plugins: readonly SourcePlugin[];
	readonly signature: null;
};

export type SourcePlugin = {
	readonly id: string;
	readonly version: string;
	/** The description of its package.json; absent when that names none. */
	readonly description?: string;
	/** Absent in sources built before it was listed, meaning no requirements. */
	readonly requires?: Readonly<Record<string, string>>;
	readonly artifact: {
		readonly url: string;
		readonly sha256: string;
	};
};
