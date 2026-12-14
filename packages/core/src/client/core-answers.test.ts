import { describe, expect, test } from "bun:test";
import type { Schema } from "@workbench/sdk";
import type { z } from "zod";
import { coreOperations } from "../core-operations.ts";
import { jsonSchemaReaderOf } from "../json-schema.ts";
import { foundLayout } from "../layouts.ts";
import { NO_LINK_TYPES } from "../link-types.ts";
import { linkPage } from "../links.ts";
import { objectPage } from "../object-register.ts";
import { listedOverrides, NO_OVERRIDES } from "../overrides.ts";
import {
	activatedPlugin,
	installedPlugins,
	NO_ATTEMPTED_PLUGINS,
} from "../plugin-administration.ts";
import { downgradedPlugin } from "../plugin-downgrades.ts";
import { installedPlugin } from "../plugin-installation.ts";
import {
	listedRegistrations,
	NO_REGISTRATIONS,
} from "../plugin-registrations.ts";
import { listedSources, sourceSummary } from "../plugin-sources.ts";
import {
	uninstallationPreview,
	uninstalledPlugin,
} from "../plugin-uninstallation.ts";
import { checkedSources, updatedPlugin } from "../plugin-updates.ts";
import { listedSettings } from "../setting-operations.ts";
import { NO_SETTINGS } from "../settings.ts";
import { listedShortcuts } from "../shortcuts.ts";
import { WORKBENCH_VERSION } from "../workbench-version.ts";
import {
	describedWorkspaceLayout,
	openedWorkspaceLayout,
	workspaceLayoutPage,
} from "../workspace-layouts.ts";
import { workspacePage } from "../workspaces.ts";
import { personalShortcutsSchema } from "./commands-api.ts";
import { foundObjectsSchema, linkPageSchema } from "./links-api.ts";
import { overrideListSchema } from "./overrides.ts";
import {
	activatedPluginSchema,
	downgradedPluginSchema,
	installedFromSourceSchema,
	installedPluginsSchema,
	sourceSummarySchema,
	sourcesSchema,
	uninstallationPreviewSchema,
	uninstalledSchema,
	updatedPluginSchema,
	updatesCheckSchema,
} from "./plugin-administration-api.ts";
import { registrationListSchema } from "./registrations-api.ts";
import { listedSettingsSchema } from "./settings-api.ts";
import {
	foundLayoutSchema,
	openedWorkspaceLayoutSchema,
	workspaceLayoutListSchema,
	workspaceLayoutSummarySchema,
	workspaceListSchema,
} from "./workspace-api.ts";

type AnswerPair = {
	readonly operation: string;
	readonly answer: Schema<unknown>;
};

// The pair compiles only while every answer the schema of the operation lets
// through is an input the schema of the client parses: `tsc` is what fails
// when the two drift apart. Fields the client does not read are no drift, and
// a refinement of the client (a format of a string) is not seen by the types.
function parsedBy<Client extends z.ZodType>(
	_client: Client,
	operation: string,
	answer: Schema<z.input<Client>>,
): AnswerPair {
	return { operation, answer };
}

const PAIRS: readonly AnswerPair[] = [
	parsedBy(listedSettingsSchema, "core.listSettings", listedSettings),
	parsedBy(listedSettingsSchema, "core.listPersonalSettings", listedSettings),
	parsedBy(listedSettingsSchema, "core.listInstanceSettings", listedSettings),
	parsedBy(
		installedPluginsSchema,
		"core.listInstalledPlugins",
		installedPlugins,
	),
	parsedBy(activatedPluginSchema, "core.activatePlugin", activatedPlugin),
	parsedBy(sourcesSchema, "core.listSources", listedSources),
	parsedBy(sourceSummarySchema, "core.addSource", sourceSummary),
	parsedBy(sourceSummarySchema, "core.addPrivateSource", sourceSummary),
	parsedBy(sourceSummarySchema, "core.changeSourceToken", sourceSummary),
	parsedBy(installedFromSourceSchema, "core.installPlugin", installedPlugin),
	parsedBy(
		uninstallationPreviewSchema,
		"core.previewPluginUninstallation",
		uninstallationPreview,
	),
	parsedBy(uninstalledSchema, "core.uninstallPlugin", uninstalledPlugin),
	parsedBy(updatesCheckSchema, "core.checkForUpdates", checkedSources),
	parsedBy(updatedPluginSchema, "core.updatePlugin", updatedPlugin),
	parsedBy(downgradedPluginSchema, "core.downgradePlugin", downgradedPlugin),
	parsedBy(
		registrationListSchema,
		"core.listPluginRegistrations",
		listedRegistrations,
	),
	parsedBy(foundObjectsSchema, "core.searchObjects", objectPage),
	parsedBy(linkPageSchema, "core.listLinks", linkPage),
	parsedBy(linkPageSchema, "core.listBacklinks", linkPage),
	parsedBy(workspaceListSchema, "core.listWorkspaces", workspacePage),
	parsedBy(foundLayoutSchema, "core.findLayout", foundLayout),
	parsedBy(
		workspaceLayoutListSchema,
		"core.listWorkspaceLayouts",
		workspaceLayoutPage,
	),
	parsedBy(
		openedWorkspaceLayoutSchema,
		"core.getWorkspaceLayout",
		openedWorkspaceLayout,
	),
	parsedBy(
		workspaceLayoutSummarySchema,
		"core.publishLayout",
		describedWorkspaceLayout,
	),
	parsedBy(overrideListSchema, "core.listOverrides", listedOverrides),
	parsedBy(personalShortcutsSchema, "core.listShortcuts", listedShortcuts),
];

const OPERATIONS = coreOperations({
	settings: NO_SETTINGS,
	linkTypes: NO_LINK_TYPES,
	overrides: NO_OVERRIDES,
	registrations: NO_REGISTRATIONS,
	attempted: NO_ATTEMPTED_PLUGINS,
	workbenchVersion: WORKBENCH_VERSION,
});

describe("the answer a client schema is checked against", () => {
	test.each(PAIRS)("is the output of $operation", ({ operation, answer }) => {
		const registered = OPERATIONS.find(({ name }) => name === operation);

		expect(registered?.describeOutput()).toEqual(
			jsonSchemaReaderOf(answer, "output")(),
		);
	});
});
