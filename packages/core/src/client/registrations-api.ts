import { OPERATION_KINDS } from "@workbench/sdk";
import { z } from "zod";
import { callOperation, type Session } from "./session.ts";

const listedRegistrationsSchema = z.object({
	plugin: z.string(),
	operations: z.array(
		z.object({ name: z.string(), kind: z.enum(OPERATION_KINDS) }),
	),
	extensionPoints: z.array(
		z.object({
			name: z.string(),
			contributions: z.array(z.object({ plugin: z.string() })),
		}),
	),
	events: z.array(z.object({ name: z.string(), version: z.number() })),
	subscriptions: z.array(z.object({ event: z.string() })),
});

/** What an active plugin registers on the server, as `core.listPluginRegistrations` names it. */
export type ListedRegistrations = z.infer<typeof listedRegistrationsSchema>;

export async function listPluginRegistrations(
	session: Session,
): Promise<readonly ListedRegistrations[]> {
	return listedRegistrationsOf(
		await callOperation(
			session,
			"/api/operations/core.listPluginRegistrations",
			{},
		),
	);
}

export function listedRegistrationsOf(
	output: unknown,
): readonly ListedRegistrations[] {
	return z.object({ plugins: z.array(listedRegistrationsSchema) }).parse(output)
		.plugins;
}
