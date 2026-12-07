/**
 * The format of a plugin artifact and of the `workbench-source.json` that
 * offers it (ADR-0057): `@workbench/build` writes it, the instance reads it.
 * A change of a shape here is a new `format`.
 */

export const ARTIFACT_FORMAT = 1;

/** The description of an artifact, at the root of its archive. */
export const ARTIFACT_DESCRIPTION_FILE = "artifact.json";

/** The only directory of an artifact the instance serves to the browser. */
export const ARTIFACT_CLIENT_DIRECTORY = "client";

export const SOURCE_FORMAT = 1;

/** The file of a source that lists its plugins and their artifacts. */
export const SOURCE_FILE = "workbench-source.json";

/** Paths are relative to the root of the artifact, separated by `/`. */
export type ArtifactDescription = {
	readonly format: typeof ARTIFACT_FORMAT;
	readonly plugin: string;
	readonly version: string;
	readonly server: string;
	readonly migrations: readonly string[];
	/** `entry` and `stylesheet` lie in `client/`; null for a plugin without a client part. */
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
	readonly artifact: {
		readonly url: string;
		/** The SHA-256 digest of the artifact file in lowercase hex. */
		readonly sha256: string;
	};
};
