import { z } from "zod";
import { callOperation, type Session } from "./session.ts";

const installedPluginsSchema = z.object({
	isRestartPending: z.boolean(),
	plugins: z.array(
		z.object({
			plugin: z.string(),
			publisher: z.string(),
			name: z.string(),
			version: z.string(),
			isMarkedActive: z.boolean(),
			isLoaded: z.boolean(),
			isRestartPending: z.boolean(),
			loadFailure: z.object({ reason: z.string() }).nullable(),
		}),
	),
});

export type InstalledPlugins = z.infer<typeof installedPluginsSchema>;

export type InstalledPlugin = InstalledPlugins["plugins"][number];

/** The code of the problem when an active plugin requires the one to deactivate. */
export const PLUGIN_REQUIRED = "core.plugin_required";

function instanceOperationPath(operation: string): string {
	return `/api/operations/${operation}`;
}

export async function listInstalledPlugins(
	session: Session,
): Promise<InstalledPlugins> {
	return installedPluginsSchema.parse(
		await callOperation(
			session,
			instanceOperationPath("core.listInstalledPlugins"),
			{},
		),
	);
}

export async function activatePlugin(
	session: Session,
	plugin: string,
): Promise<void> {
	await callOperation(session, instanceOperationPath("core.activatePlugin"), {
		plugin,
	});
}

export async function deactivatePlugin(
	session: Session,
	plugin: string,
): Promise<void> {
	await callOperation(session, instanceOperationPath("core.deactivatePlugin"), {
		plugin,
	});
}

export async function restartInstance(session: Session): Promise<void> {
	await callOperation(
		session,
		instanceOperationPath("core.restartInstance"),
		{},
	);
}
