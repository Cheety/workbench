import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { quote } from "./quote.ts";

export type Migration = {
	readonly name: string;
	readonly sql: string;
};

const SQL_FILE = ".sql";

export const MIGRATION_FILE_NAME_PATTERN = "^[0-9]{4}_[a-z0-9_]+\\.sql$";

const MIGRATION_FILE_NAME = new RegExp(MIGRATION_FILE_NAME_PATTERN);

export class InvalidMigrationFileNameError extends Error {
	constructor(fileName: string) {
		super(
			`migration file ${quote(fileName)} must be named like "0001_initial_schema.sql": four digits, an underscore, lowercase letters, digits and underscores, ".sql"`,
		);
		this.name = "InvalidMigrationFileNameError";
	}
}

export async function readMigrations(
	directory: string,
): Promise<readonly Migration[]> {
	const names = (await readdir(directory)).filter((name) =>
		name.endsWith(SQL_FILE),
	);
	return migrationsInOrder(
		await Promise.all(
			names.map(async (name) => ({
				name,
				sql: await Bun.file(join(directory, name)).text(),
			})),
		),
	);
}

export function migrationsInOrder(
	migrations: readonly Migration[],
): readonly Migration[] {
	const ordered = migrations.toSorted((left, right) =>
		left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
	);
	const misnamed = ordered.find(({ name }) => !MIGRATION_FILE_NAME.test(name));
	if (misnamed !== undefined)
		throw new InvalidMigrationFileNameError(misnamed.name);
	return ordered;
}
