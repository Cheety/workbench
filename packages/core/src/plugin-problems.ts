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
	plugin_required: PLUGIN_REQUIRED,
});

/** The codes a caller of a core operation has to expect for the errors it declares. */
export type CoreProblemCode<Errors extends OperationErrors> =
	OperationProblemCode<typeof CORE_OWNER_NAME, Errors>;
