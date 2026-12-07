import { PLUGIN_FILES_PATH_PREFIX } from "./client/shell-release.ts";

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

export function servedPathOf(digest: string, file: string): string {
	return `${servedDirectoryOf(digest)}${file}`;
}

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
