/**
 * Verification fixture, not a product plugin: `beta/digest` contributes nothing but its migration, a view in its
 * own schema over the notes table of `acme/notes`. The view depends on the schema of `acme/notes`, so a Snapshot of
 * `acme/notes` cannot be restored while it exists (journey `plugin-downgrade-restore-blocked`). It names no
 * dependency on `acme/notes`, so no dependency check refuses the downgrade before the restore check does.
 */
import { DATABASE_CAPABILITY, definePlugin } from "@workbench/sdk";

export default definePlugin({
	manifest: {
		name: "beta/digest",
		capabilities: [DATABASE_CAPABILITY],
	},
});
