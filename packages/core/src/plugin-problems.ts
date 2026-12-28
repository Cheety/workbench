import {
	defineOperationErrors,
	type OperationErrors,
	type OperationProblemCode,
} from "@workbench/sdk";
import type { CORE_OWNER_NAME } from "./owner.ts";

const PLUGIN_NOT_INSTALLED = {
	kind: "not_found",
	description: "the plugin is not installed",
} as const;

const PLUGIN_REQUIRED = {
	kind: "conflict",
	description: "active plugins require the plugin, or its installed version",
} as const;

export const activatePluginErrors = defineOperationErrors({
	plugin_not_installed: PLUGIN_NOT_INSTALLED,
	plugin_requirements_unmet: {
		kind: "conflict",
		description:
			"plugins the plugin requires are not active in a matching version",
	},
});

export const deactivatePluginErrors = defineOperationErrors({
	plugin_not_installed: PLUGIN_NOT_INSTALLED,
	plugin_required: PLUGIN_REQUIRED,
});

export const previewPluginUninstallationErrors = defineOperationErrors({
	plugin_not_installed: PLUGIN_NOT_INSTALLED,
});

export const uninstallPluginErrors = defineOperationErrors({
	plugin_not_installed: PLUGIN_NOT_INSTALLED,
	plugin_required: PLUGIN_REQUIRED,
});

export const downgradePluginErrors = defineOperationErrors({
	plugin_not_installed: PLUGIN_NOT_INSTALLED,
	plugin_data_deletion_pending: {
		kind: "conflict",
		description: "the data of the plugin is deleted at the next start",
	},
	plugin_downgrade_not_older: {
		kind: "conflict",
		description: "the version is not older than the installed one",
	},
	plugin_snapshot_not_found: {
		kind: "not_found",
		description: "no Snapshot of the plugin in the version is kept",
	},
	plugin_snapshot_not_restorable: {
		kind: "conflict",
		description:
			"the Snapshot names applied migrations that its artifact lacks",
	},
	plugin_snapshot_restore_blocked: {
		kind: "conflict",
		description:
			"objects outside the plugin's schema depend on it, or a NOT NULL column of a core table gets no value from the Snapshot",
	},
	plugin_incompatible_workbench: {
		kind: "rejected",
		description:
			"the version of the instance is outside the workbench range of the Snapshot's artifact",
	},
	plugin_required: PLUGIN_REQUIRED,
});

const SOURCE_NOT_FOUND = {
	kind: "not_found",
	description: "the instance has no source of the publisher",
} as const;

const SOURCE_PUBLISHER_CHANGED = {
	kind: "conflict",
	description: "the source names another publisher than the instance knows",
} as const;

const TOO_MANY_SECRETS = {
	kind: "rejected",
	description:
		"the instance keeps as many secrets as it may, the tokens of its private sources among them",
} as const;

/** The errors of a source that could not be fetched, one per reason the fetch fails for. */
export const sourceFailureErrors = defineOperationErrors({
	source_timed_out: {
		kind: "rejected",
		description: "the source did not answer in time",
	},
	source_server_error: {
		kind: "rejected",
		description: "the source answered with a server error",
	},
	source_not_served: {
		kind: "rejected",
		description:
			"the source does not serve its workbench-source.json at the URL or to the token, or its token cannot be opened",
	},
	source_too_large: {
		kind: "rejected",
		description: "the workbench-source.json of the source is too large",
	},
	source_invalid: {
		kind: "rejected",
		description: "the workbench-source.json of the source is invalid",
	},
	source_unreachable: {
		kind: "rejected",
		description: "the source cannot be reached",
	},
});

/** The errors of an artifact that could not be downloaded, one per reason the download fails for. */
export const artifactDownloadErrors = defineOperationErrors({
	artifact_timed_out: {
		kind: "rejected",
		description: "the artifact did not arrive in time",
	},
	artifact_server_error: {
		kind: "rejected",
		description: "the download of the artifact met a server error",
	},
	artifact_not_served: {
		kind: "rejected",
		description: "the artifact is not served at the URL the source names",
	},
	artifact_too_large: {
		kind: "rejected",
		description: "the artifact is larger than the instance accepts",
	},
	artifact_unreachable: {
		kind: "rejected",
		description: "the artifact cannot be reached",
	},
});

/** The errors of a downloaded artifact that is invalid, one per problem it can have. */
export const invalidArtifactErrors = defineOperationErrors({
	artifact_invalid: {
		kind: "rejected",
		description: "the artifact is no archive of a plugin",
	},
	artifact_name_mismatch: {
		kind: "rejected",
		description: "the artifact names another plugin than the source",
	},
	artifact_version_mismatch: {
		kind: "rejected",
		description: "the artifact names another version than the source",
	},
	artifact_catalog_invalid: {
		kind: "rejected",
		description: "the catalog of the artifact is invalid",
	},
});

const confirmedArtifactErrors = defineOperationErrors({
	...sourceFailureErrors,
	...artifactDownloadErrors,
	...invalidArtifactErrors,
	source_not_found: SOURCE_NOT_FOUND,
	plugin_not_offered: {
		kind: "not_found",
		description: "the source of the publisher does not offer the plugin",
	},
	plugin_offer_changed: {
		kind: "conflict",
		description:
			"the source no longer offers the confirmed version and digest, or moved while the artifact was fetched",
	},
	artifact_digest_mismatch: {
		kind: "rejected",
		description: "the artifact has another digest than the source names",
	},
	artifact_unsafe_path: {
		kind: "rejected",
		description: "the artifact holds a path outside its directory",
	},
	plugin_incompatible_workbench: {
		kind: "rejected",
		description:
			"the version of the instance is outside the workbench range of the plugin",
	},
	plugin_requirements_unavailable: {
		kind: "rejected",
		description:
			"a plugin the plugin requires is neither installed nor offered by a source in a matching version",
	},
});

export const installPluginErrors = defineOperationErrors({
	...confirmedArtifactErrors,
	plugin_already_installed: {
		kind: "conflict",
		description: "the plugin is already installed",
	},
});

export const checkForUpdatesErrors = defineOperationErrors({});

export const updatePluginErrors = defineOperationErrors({
	...confirmedArtifactErrors,
	plugin_not_installed: PLUGIN_NOT_INSTALLED,
	source_publisher_changed: {
		kind: "rejected",
		description: SOURCE_PUBLISHER_CHANGED.description,
	},
	plugin_update_not_newer: {
		kind: "conflict",
		description: "the version is not newer than the installed one",
	},
	plugin_installation_changed: {
		kind: "conflict",
		description:
			"the plugin was updated or reinstalled while the artifact was fetched",
	},
	plugin_required: PLUGIN_REQUIRED,
});

export const listSourcesErrors = defineOperationErrors({});

export const addSourceErrors = defineOperationErrors({
	...sourceFailureErrors,
	source_publisher_reserved: {
		kind: "rejected",
		description:
			"the source names a publisher the instance reserves for its built-in plugins",
	},
	source_publisher_taken: {
		kind: "conflict",
		description:
			"the instance already has a source or a built-in plugin of the publisher",
	},
});

export const addPrivateSourceErrors = defineOperationErrors({
	...addSourceErrors,
	too_many_secrets: TOO_MANY_SECRETS,
});

export const changeSourceUrlErrors = defineOperationErrors({
	...sourceFailureErrors,
	source_not_found: SOURCE_NOT_FOUND,
	source_publisher_changed: SOURCE_PUBLISHER_CHANGED,
});

export const changeSourceTokenErrors = defineOperationErrors({
	...sourceFailureErrors,
	source_not_found: SOURCE_NOT_FOUND,
	source_publisher_changed: SOURCE_PUBLISHER_CHANGED,
	source_url_changed: {
		kind: "conflict",
		description: "the source moved to another URL while it was fetched",
	},
	too_many_secrets: TOO_MANY_SECRETS,
});

export const removeSourceErrors = defineOperationErrors({
	source_not_found: SOURCE_NOT_FOUND,
});

/** The codes a caller of a core operation has to expect for the errors it declares. */
export type CoreProblemCode<Errors extends OperationErrors> =
	OperationProblemCode<typeof CORE_OWNER_NAME, Errors>;
