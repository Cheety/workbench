import type { Actor } from "@workbench/sdk";
import type { SQL } from "bun";
import { z } from "zod";
import { actorIdSchema } from "./actor-id.ts";
import { type Owner, ownerName } from "./owner.ts";
import { quote } from "./quote.ts";

export type PluginServiceAccountSources = {
	readonly now: () => Date;
	readonly newId: () => string;
};

export class PluginServiceAccountNotFoundError extends Error {
	constructor(owner: Owner) {
		super(`${quote(ownerName(owner))} has no plugin service account`);
		this.name = "PluginServiceAccountNotFoundError";
	}
}

export async function providePluginServiceAccounts(
	sql: SQL,
	plugins: readonly string[],
	{ now, newId }: PluginServiceAccountSources,
): Promise<void> {
	if (plugins.length === 0) return;
	await sql`
		INSERT INTO core.service_accounts (id, name, plugin, created_at)
		SELECT provided.id, provided.plugin, provided.plugin, ${now()}
		FROM unnest(
			${sql.array(
				plugins.map(() => newId()),
				"UUID",
			)}::uuid[],
			${sql.array([...plugins], "TEXT")}::text[]
		) AS provided (id, plugin)
		ON CONFLICT (plugin) DO NOTHING`;
}

const pluginServiceAccountRow = z.object({ id: actorIdSchema });

export async function getPluginServiceAccount(
	sql: SQL,
	owner: Owner,
): Promise<Actor> {
	switch (owner.kind) {
		case "core":
			throw new PluginServiceAccountNotFoundError(owner);
		case "plugin": {
			const [row] = z
				.array(pluginServiceAccountRow)
				.max(1)
				.parse(
					await sql`SELECT id FROM core.service_accounts WHERE plugin = ${owner.name}`,
				);
			if (row === undefined) throw new PluginServiceAccountNotFoundError(owner);
			return { kind: "service_account", id: row.id };
		}
	}
}
