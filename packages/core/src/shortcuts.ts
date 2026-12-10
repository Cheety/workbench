import {
	defineOperationErrors,
	defineRight,
	isShortcut,
	MAX_SHORTCUT_LENGTH,
	OperationError,
} from "@workbench/sdk";
import { z } from "zod";
import { NO_AUDIT_SUBJECT } from "./audit-subject.ts";
import { COMMAND_NAME } from "./command-name.ts";
import { defineInstanceOperation } from "./operation-registry.ts";
import { PALETTE_SHORTCUT } from "./palette-shortcut.ts";
import { quote } from "./quote.ts";

export const MAX_SHORTCUTS_OF_AN_ACTOR = 500;

const MAX_COMMAND_LENGTH = 200;

const SHORTCUTS_LOCK_SPACE = 0x73686f72;

export const shortcutChoose = defineRight({
	name: "core.shortcut.choose",
	defaultRoles: [],
});

const command = z
	.string()
	.max(MAX_COMMAND_LENGTH)
	.regex(COMMAND_NAME, "Not a command named <plugin>.<id>");

const shortcut = z
	.string()
	.max(MAX_SHORTCUT_LENGTH)
	.refine(isShortcut, "Not a shortcut such as Ctrl+Alt+J");

const personalShortcut = z.object({
	command,
	shortcut: shortcut.nullable(),
});

const storedShortcut = z.object({
	command: z.string(),
	shortcut: z.string().nullable(),
});

const takenBy = z.object({ command: z.string() });

export const listedShortcuts = z.object({
	shortcuts: z.array(personalShortcut),
});

export const listShortcutsOperation = defineInstanceOperation({
	name: "listShortcuts",
	kind: "query",
	right: shortcutChoose.name,
	input: z.object({}),
	output: listedShortcuts,
	errors: defineOperationErrors({}),
	execute: async (_input, ctx) => {
		const rows = await ctx.sql`
			SELECT command, shortcut FROM core.shortcuts
			WHERE actor_kind = ${ctx.actor.kind} AND actor_id = ${ctx.actor.id}
			ORDER BY command
			LIMIT ${MAX_SHORTCUTS_OF_AN_ACTOR}`;
		return { shortcuts: z.array(storedShortcut).parse(rows) };
	},
});

export const setShortcutOperation = defineInstanceOperation({
	name: "setShortcut",
	kind: "mutation",
	right: shortcutChoose.name,
	input: personalShortcut,
	output: personalShortcut,
	errors: defineOperationErrors({
		shortcut_reserved: {
			kind: "rejected",
			description:
				"the shortcut opens the command palette and cannot be assigned to a command",
		},
		shortcut_taken: {
			kind: "conflict",
			description: "the shortcut is already assigned to another command",
		},
		too_many_shortcuts: {
			kind: "rejected",
			description:
				"an actor gives as many commands a shortcut of their own as it may",
		},
	}),
	execute: async (chosen, ctx) => {
		const { kind, id } = ctx.actor;
		if (chosen.shortcut === PALETTE_SHORTCUT)
			throw new OperationError(
				"rejected",
				"shortcut_reserved",
				`the shortcut ${quote(PALETTE_SHORTCUT)} opens the command palette and is no command's`,
			);
		await ctx.sql`
			SELECT pg_advisory_xact_lock(${SHORTCUTS_LOCK_SPACE}, hashtext(${`${kind}:${id}`}))`;
		if (chosen.shortcut !== null) {
			const [holder] = z
				.array(takenBy)
				.max(1)
				.parse(
					await ctx.sql`
						SELECT command FROM core.shortcuts
						WHERE actor_kind = ${kind} AND actor_id = ${id}
							AND shortcut = ${chosen.shortcut} AND command <> ${chosen.command}`,
				);
			if (holder !== undefined)
				throw new OperationError(
					"conflict",
					"shortcut_taken",
					`the shortcut ${quote(chosen.shortcut)} is already the shortcut of the command ${quote(holder.command)}`,
				);
		}
		const stored = await ctx.sql`
			INSERT INTO core.shortcuts (actor_kind, actor_id, command, shortcut, set_at)
			SELECT ${kind}, ${id}, ${chosen.command}, ${chosen.shortcut}, ${ctx.now()}
			WHERE (
				SELECT count(*) FROM core.shortcuts WHERE actor_kind = ${kind} AND actor_id = ${id}
			) < ${MAX_SHORTCUTS_OF_AN_ACTOR}
				OR EXISTS (
					SELECT 1 FROM core.shortcuts
					WHERE actor_kind = ${kind} AND actor_id = ${id} AND command = ${chosen.command}
				)
			ON CONFLICT (actor_kind, actor_id, command)
			DO UPDATE SET shortcut = EXCLUDED.shortcut, set_at = EXCLUDED.set_at
			RETURNING command`;
		if (stored.length === 0)
			throw new OperationError(
				"rejected",
				"too_many_shortcuts",
				`an actor gives at most ${MAX_SHORTCUTS_OF_AN_ACTOR} commands a shortcut of their own; clear one first`,
			);
		return chosen;
	},
	auditSubject: () => NO_AUDIT_SUBJECT,
});

export const clearShortcutOperation = defineInstanceOperation({
	name: "clearShortcut",
	kind: "mutation",
	right: shortcutChoose.name,
	input: z.object({ command }),
	output: z.object({ command: z.string() }),
	errors: defineOperationErrors({}),
	execute: async (cleared, ctx) => {
		await ctx.sql`
			DELETE FROM core.shortcuts
			WHERE actor_kind = ${ctx.actor.kind} AND actor_id = ${ctx.actor.id}
				AND command = ${cleared.command}`;
		return cleared;
	},
	auditSubject: () => NO_AUDIT_SUBJECT,
});
