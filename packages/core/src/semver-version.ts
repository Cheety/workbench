const SEMVER_VERSION =
	/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

declare const semVerVersionBrand: unique symbol;

/** A version such as `1.2.0`, as isSemVerVersion accepts it. */
export type SemVerVersion = string & { readonly [semVerVersionBrand]: true };

/** Whether a value is a SemVer 2.0.0 version without a range or a leading `v`. */
export function isSemVerVersion(value: unknown): value is SemVerVersion {
	return typeof value === "string" && SEMVER_VERSION.test(value);
}
