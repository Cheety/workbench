import {
	defineRight,
	OperationError,
	OVERRIDE_KINDS,
	type OverrideKind,
} from "@workbench/sdk";
import { z } from "zod";
import { type AuditSubject, NO_AUDIT_SUBJECT } from "./audit-subject.ts";
import { CAMEL_CASE } from "./command-name.ts";
import { isRecord } from "./is-record.ts";
import { defineInstanceOperation } from "./operation-registry.ts";
import {
	isPluginId,
	MAX_PLUGIN_ID_LENGTH,
	PLUGIN_ID_PATTERN,
} from "./plugin-id.ts";
import { quote } from "./quote.ts";

export const MAX_OVERRIDES_OF_A_PLUGIN = 50;

const MAX_OVERRIDE_ID_LENGTH = 64;

const MAX_OVERRIDE_TARGET_LENGTH =
	MAX_PLUGIN_ID_LENGTH + 1 + MAX_OVERRIDE_ID_LENGTH;

const OVERRIDE_TARGET = new RegExp(
	`^(${PLUGIN_ID_PATTERN})\\.[a-z][a-zA-Z0-9]*$`,
);

/** An override an active plugin declares, as the core lists and approves it. */
export type DeclaredOverride = {
	readonly plugin: string;
	readonly kind: OverrideKind;
	readonly target: string;
	readonly replacement: string;
};

/** The overrides of the active plugins, by kind, target and plugin. */
export type OverrideCatalog = readonly DeclaredOverride[];

export const NO_OVERRIDES: OverrideCatalog = [];

export function catalogOverrides(
	overrides: readonly DeclaredOverride[],
): OverrideCatalog {
	return overrides.toSorted(
		(left, right) =>
			compare(left.kind, right.kind) ||
			compare(left.target, right.target) ||
			compare(left.plugin, right.plugin),
	);
}

function compare(left: string, right: string): number {
	if (left === right) return 0;
	return left < right ? -1 : 1;
}

export type OverridesRead = {
	readonly value: readonly DeclaredOverride[];
	readonly problems: readonly string[];
};

export function readOverrides(
	plugin: string,
	declared: unknown,
): OverridesRead {
	if (declared === undefined) return { value: [], problems: [] };
	if (!Array.isArray(declared))
		return { value: [], problems: ["overrides must be a list of overrides"] };
	if (declared.length > MAX_OVERRIDES_OF_A_PLUGIN)
		return {
			value: [],
			problems: [
				`a plugin declares at most ${MAX_OVERRIDES_OF_A_PLUGIN} overrides`,
			],
		};
	const value: DeclaredOverride[] = [];
	const problems: string[] = [];
	for (const [position, candidate] of declared.entries()) {
		const read = readOverride(plugin, candidate);
		if (typeof read === "string") {
			problems.push(`overrides[${position}] ${read}`);
			continue;
		}
		if (
			value.some(
				(other) => other.kind === read.kind && other.target === read.target,
			)
		) {
			problems.push(
				`the ${read.kind} ${quote(read.target)} is overridden more than once`,
			);
			continue;
		}
		value.push(read);
	}
	return { value, problems };
}

function readOverride(
	plugin: string,
	candidate: unknown,
): DeclaredOverride | string {
	if (!isRecord(candidate)) return "must be an override definition";
	const { kind, target, replacement } = candidate;
	if (!isOverrideKind(kind))
		return `must be of kind ${OVERRIDE_KINDS.map(quote).join(" or ")}`;
	const targetPlugin = targetPluginOf(target);
	if (typeof target !== "string" || targetPlugin === undefined)
		return `must name its target as the plugin ID of another plugin and the id of its ${kind} in camelCase, joined by a dot, such as ${quote("workbench/reference.overview")}`;
	if (targetPlugin === plugin)
		return `must override a ${kind} of another plugin, not of plugin ${quote(plugin)} itself`;
	if (!isOverrideId(replacement))
		return `must name as replacement the id of a ${kind} of plugin ${quote(plugin)} in camelCase, such as ${quote("overview")}`;
	return { plugin, kind, target, replacement };
}

function isOverrideKind(value: unknown): value is OverrideKind {
	return OVERRIDE_KINDS.some((kind) => kind === value);
}

function isOverrideId(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length <= MAX_OVERRIDE_ID_LENGTH &&
		CAMEL_CASE.test(value)
	);
}

function targetPluginOf(target: unknown): string | undefined {
	if (typeof target !== "string" || target.length > MAX_OVERRIDE_TARGET_LENGTH)
		return undefined;
	const plugin = OVERRIDE_TARGET.exec(target)?.[1];
	return isPluginId(plugin) ? plugin : undefined;
}

export const overrideRead = defineRight({
	name: "core.override.read",
	defaultRoles: [],
});

export const overrideAdminister = defineRight({
	name: "core.override.administer",
	defaultRoles: [],
});

const overrideKind = z.enum(OVERRIDE_KINDS);

const namedOverride = z.object({
	plugin: z
		.string()
		.max(MAX_PLUGIN_ID_LENGTH)
		.refine(isPluginId, "Not a plugin ID such as workbench/reference"),
	kind: overrideKind,
	target: z
		.string()
		.max(MAX_OVERRIDE_TARGET_LENGTH)
		.refine(
			(target) => targetPluginOf(target) !== undefined,
			"Not a view or command named <plugin>.<id>",
		),
});

type NamedOverride = z.infer<typeof namedOverride>;

const approvalState = namedOverride.extend({ isApproved: z.boolean() });

const listedOverrides = z.object({
	overrides: z.array(
		z.object({
			plugin: z.string(),
			kind: overrideKind,
			target: z.string(),
			replacement: z.string(),
			isApproved: z.boolean(),
		}),
	),
});

const approvalRow = z.object({
	plugin: z.string(),
	kind: overrideKind,
	target: z.string(),
});

function overrideAuditSubject({
	plugin,
	kind,
	target,
}: NamedOverride): AuditSubject {
	return { ...NO_AUDIT_SUBJECT, override: { plugin, kind, target } };
}

function isSameOverride(left: NamedOverride, right: NamedOverride): boolean {
	return (
		left.plugin === right.plugin &&
		left.kind === right.kind &&
		left.target === right.target
	);
}

function getOverride(
	catalog: OverrideCatalog,
	named: NamedOverride,
): DeclaredOverride {
	const declared = catalog.find((candidate) =>
		isSameOverride(candidate, named),
	);
	if (declared === undefined)
		throw new OperationError(
			"not_found",
			"override_not_found",
			`no active plugin ${quote(named.plugin)} declares an override of the ${named.kind} ${quote(named.target)}`,
		);
	return declared;
}

/** The operations on the overrides the active plugins declare. */
export function overrideOperationsOf(catalog: OverrideCatalog) {
	const declaringPluginsJson = JSON.stringify([
		...new Set(catalog.map(({ plugin }) => plugin)),
	]);

	const listOverrides = defineInstanceOperation({
		name: "listOverrides",
		kind: "query",
		right: overrideRead.name,
		input: z.object({}),
		output: listedOverrides,
		execute: async (_input, ctx) => {
			const approvals = z.array(approvalRow).parse(
				await ctx.sql`
					SELECT plugin, kind, target FROM core.override_approvals
					WHERE plugin IN (SELECT jsonb_array_elements_text(${declaringPluginsJson}::text::jsonb))`,
			);
			return {
				overrides: catalog.map((declared) => ({
					...declared,
					isApproved: approvals.some((approval) =>
						isSameOverride(approval, declared),
					),
				})),
			};
		},
	});

	const approveOverride = defineInstanceOperation({
		name: "approveOverride",
		kind: "mutation",
		right: overrideAdminister.name,
		input: namedOverride,
		output: approvalState,
		execute: async (named, ctx) => {
			const { plugin, kind, target } = getOverride(catalog, named);
			await ctx.sql`
				INSERT INTO core.override_approvals (kind, target, plugin, approved_at)
				VALUES (${kind}, ${target}, ${plugin}, ${ctx.now()})
				ON CONFLICT (kind, target) DO NOTHING`;
			const [holder] = z
				.array(z.object({ plugin: z.string() }))
				.max(1)
				.parse(
					await ctx.sql`
						SELECT plugin FROM core.override_approvals
						WHERE kind = ${kind} AND target = ${target}`,
				);
			if (holder !== undefined && holder.plugin !== plugin)
				throw new OperationError(
					"conflict",
					"override_taken",
					`the ${kind} ${quote(target)} is already overridden by plugin ${quote(holder.plugin)}; revoke that override first`,
				);
			return { plugin, kind, target, isApproved: true };
		},
		auditSubject: (_input, output) => overrideAuditSubject(output),
	});

	const revokeOverride = defineInstanceOperation({
		name: "revokeOverride",
		kind: "mutation",
		right: overrideAdminister.name,
		input: namedOverride,
		output: approvalState,
		execute: async (named, ctx) => {
			await ctx.sql`
				DELETE FROM core.override_approvals
				WHERE kind = ${named.kind} AND target = ${named.target}
					AND plugin = ${named.plugin}`;
			return { ...named, isApproved: false };
		},
		auditSubject: (_input, output) => overrideAuditSubject(output),
	});

	return { listOverrides, approveOverride, revokeOverride };
}
