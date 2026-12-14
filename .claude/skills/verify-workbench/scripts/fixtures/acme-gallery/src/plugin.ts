/**
 * Verification fixture, not a product plugin: `acme/gallery` contributes nothing and names one optional
 * dependency per state the plugin administration reports after activating it, on the baseline of a run
 * (default-layout 0.1.0 and reference 0.1.0 active, tasks 0.1.0 inactive): reference is `active`, tasks
 * `inactive`, default-layout `version_mismatch`, the two acme plugins `not_installed`; the long ID tests wrapping.
 */
import { definePlugin } from "@workbench/sdk";

export default definePlugin({
	manifest: {
		name: "acme/gallery",
		requires: {},
		optional: {
			"workbench/reference": "*",
			"workbench/tasks": "*",
			"workbench/default-layout": "^2.0.0",
			"acme/maps": "^1.0.0",
			"acme/bildergalerie-erweiterung-mit-langem-namen": "^1.0.0",
		},
	},
});
