import { PLUGIN_FILES_PATH_PREFIX } from "./client/shell-release.ts";

/**
 * The served files of an artifact lie below the first hex digits of its
 * digest: 64 bits tell the artifacts of an instance apart, while the full
 * digest would make the list of active plugins, which names two of these
 * paths per plugin, longer by nearly 100 bytes per plugin.
 */
const SERVED_DIGEST_LENGTH = 16;

export type ServingArtifact = {
	readonly digest: string;
	readonly servesFiles: boolean;
};

export type ServedDirectoryClaim<T extends ServingArtifact> =
	| { readonly kind: "claimed"; readonly artifact: T }
	| {
			readonly kind: "collides";
			readonly artifact: T;
			readonly holder: T;
			readonly directory: string;
	  };

/**
 * The URL path of a client file of the artifact with this digest; `file` is
 * its path below `client/`, so relative imports between chunks stay valid.
 */
export function servedPathOf(digest: string, file: string): string {
	return `${servedDirectoryOf(digest)}${file}`;
}

/**
 * Hands each artifact that serves files the directory of its digest prefix,
 * in order. A later artifact with another digest but the same prefix
 * collides with the one that holds the directory.
 */
export function servedDirectoryClaims<T extends ServingArtifact>(
	artifacts: readonly T[],
): readonly ServedDirectoryClaim<T>[] {
	const holders = new Map<string, T>();
	return artifacts.map((artifact): ServedDirectoryClaim<T> => {
		if (!artifact.servesFiles) return { kind: "claimed", artifact };
		const directory = servedDirectoryOf(artifact.digest);
		const holder = holders.get(directory);
		if (holder === undefined) holders.set(directory, artifact);
		else if (holder.digest !== artifact.digest)
			return { kind: "collides", artifact, holder, directory };
		return { kind: "claimed", artifact };
	});
}

function servedDirectoryOf(digest: string): string {
	return `${PLUGIN_FILES_PATH_PREFIX}${digest.slice(0, SERVED_DIGEST_LENGTH)}/`;
}
