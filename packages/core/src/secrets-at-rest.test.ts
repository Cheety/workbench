import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { type ApiInstance, startApiInstance } from "./testing/api-instance.ts";

const FORGE_TOKEN = "ghp_forge-token-of-the-agent";

const instances: ApiInstance[] = [];

afterEach(async () => {
	for (const instance of instances.splice(0)) await instance.stop();
});

async function startInstance(): Promise<ApiInstance> {
	const instance = await startApiInstance([]);
	instances.push(instance);
	return instance;
}

function bearer(token: string): Record<string, string> {
	return { Authorization: `Bearer ${token}` };
}

/** Every encoding of the value a column could hold it in. */
function encodingsOf(value: string): readonly string[] {
	const bytes = Buffer.from(value, "utf8");
	return [value, bytes.toString("hex"), bytes.toString("base64")];
}

/** Every row of every table of the schema core, as JSON text. */
async function rowsOfCore(api: ApiInstance): Promise<readonly string[]> {
	const tables = z.array(z.object({ table_name: z.string() })).parse(
		await api.database.sql`
				SELECT table_name FROM information_schema.tables
				WHERE table_schema = 'core' AND table_type = 'BASE TABLE'`,
	);
	const rows: string[] = [];
	for (const { table_name } of tables) {
		const found = z
			.array(z.object({ row: z.string() }))
			.parse(
				await api.database.sql.unsafe(
					`SELECT to_jsonb(t)::text AS row FROM core."${table_name}" t`,
				),
			);
		rows.push(...found.map(({ row }) => row));
	}
	return rows;
}

describe("a personal secret kept over HTTP", () => {
	test("of a service account lies in the scope service_account", async () => {
		const api = await startInstance();
		const { token } = await api.issueIdentifiedToken("owner");

		const response = await api.post(
			"/api/operations/core.setPersonalSecret",
			JSON.stringify({ name: "forge.token", value: FORGE_TOKEN }),
			bearer(token),
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			name: "forge.token",
			scope: "service_account",
			updatedAt: "2026-11-26T08:00:00.000Z",
		});
	});

	test("never comes back in a response, the log or any row of the core, only as ciphertext", async () => {
		const api = await startInstance();
		const { token } = await api.issueIdentifiedToken("owner");
		const kept = await api.post(
			"/api/operations/core.setPersonalSecret",
			JSON.stringify({ name: "forge.token", value: FORGE_TOKEN }),
			{ ...bearer(token), "Idempotency-Key": "keep-forge-token" },
		);
		const listed = await api.post(
			"/api/operations/core.listPersonalSecrets",
			"{}",
			bearer(token),
		);

		const seen = [
			await kept.text(),
			await listed.text(),
			JSON.stringify(api.logEntries),
			...(await rowsOfCore(api)),
		].join("\n");

		expect(kept.status).toBe(200);
		for (const encoding of encodingsOf(FORGE_TOKEN))
			expect(seen).not.toContain(encoding);
	});

	test("leaves no fingerprint of its input under an Idempotency-Key", async () => {
		const api = await startInstance();
		const { token } = await api.issueIdentifiedToken("owner");
		await api.post(
			"/api/operations/core.setPersonalSecret",
			JSON.stringify({ name: "forge.token", value: FORGE_TOKEN }),
			{ ...bearer(token), "Idempotency-Key": "keep-forge-token" },
		);

		const stored = await api.database.sql`
			SELECT key FROM core.idempotency_keys`;

		expect(stored).toEqual([]);
	});

	test("is stored as the nonce and ciphertext the secrets key sealed", async () => {
		const api = await startInstance();
		const { token } = await api.issueIdentifiedToken("owner");
		await api.post(
			"/api/operations/core.setPersonalSecret",
			JSON.stringify({ name: "forge.token", value: FORGE_TOKEN }),
			bearer(token),
		);

		const [stored] = z
			.array(
				z.object({
					nonce: z.instanceof(Uint8Array),
					ciphertext: z.instanceof(Uint8Array),
				}),
			)
			.parse(
				await api.database.sql`SELECT nonce, ciphertext FROM core.secrets`,
			);

		expect(stored?.nonce.length).toBe(12);
		expect(stored?.ciphertext.length).toBe(Buffer.byteLength(FORGE_TOKEN) + 16);
	});
});
