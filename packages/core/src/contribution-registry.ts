import type { AcceptedContribution, ExtensionPoint } from "@workbench/sdk";
import { describeThrown, summarize } from "./failure-reason.ts";
import { type HookTimeout, runWithin } from "./hook-timeout.ts";
import { isRecord } from "./is-record.ts";
import type { Logger } from "./logger.ts";
import { comparePluginIds, isPluginId } from "./plugin-id.ts";
import { quote } from "./quote.ts";
import {
	type Validation,
	type Validator,
	validatorOf,
} from "./schema-validation.ts";

const EXTENSION_POINT_KEY = /^[a-z][a-zA-Z0-9]*$/;

const MAX_EXTENSION_POINT_KEY_LENGTH = 64;

export type DeclaredExtensionPoint = {
	readonly name: string;
	readonly schema: unknown;
	readonly validate: Validator;
};

export type DeclaredContribution = {
	readonly declaringPlugin: string;
	readonly extensionPoint: string;
	readonly value: unknown;
};

export type ExtensionPointsRead = {
	readonly value: readonly DeclaredExtensionPoint[];
	readonly problems: readonly string[];
};

export type ContributionsRead = {
	readonly value: readonly DeclaredContribution[];
	readonly problems: readonly string[];
};

/** The plugin whose definition the kernel reads contributions and extension points from. */
export type ContributingPlugin = {
	readonly name: string;
	readonly extensionPoints: readonly DeclaredExtensionPoint[];
	readonly contributions: readonly DeclaredContribution[];
};

export type ContributionRegistry = {
	/**
	 * The accepted contributions to an extension point of `plugin`, ordered by
	 * contributing plugin and then as it lists them; throws
	 * `UndeclaredExtensionPointError` for an extension point the active plugin
	 * does not declare.
	 */
	contributionsTo<Contribution>(
		plugin: string,
		extensionPoint: ExtensionPoint<Contribution>,
	): Promise<readonly AcceptedContribution<Contribution>[]>;
};

export class UndeclaredExtensionPointError extends Error {
	constructor(plugin: string, extensionPoint: string) {
		super(
			`plugin ${quote(plugin)} does not declare the extension point ${quote(extensionPoint)}`,
		);
		this.name = "UndeclaredExtensionPointError";
	}
}

export function readExtensionPoints(
	plugin: string,
	declared: unknown,
): ExtensionPointsRead {
	if (declared === undefined) return { value: [], problems: [] };
	if (!Array.isArray(declared))
		return {
			value: [],
			problems: ["extensionPoints must be a list of extension points"],
		};
	const value: DeclaredExtensionPoint[] = [];
	const problems: string[] = [];
	for (const [position, candidate] of declared.entries()) {
		const key = isRecord(candidate) ? keyOf(candidate) : undefined;
		const validate = isRecord(candidate)
			? validatorOf(candidate.schema)
			: undefined;
		if (
			!isRecord(candidate) ||
			candidate.plugin !== plugin ||
			key === undefined ||
			validate === undefined
		) {
			problems.push(
				`extensionPoints[${position}] must be an extension point of plugin ${quote(plugin)} with a key in camelCase of at most ${MAX_EXTENSION_POINT_KEY_LENGTH} characters and a Standard Schema, such as defineExtensionPoint({ plugin: ${quote(plugin)}, name: "signatures", schema })`,
			);
			continue;
		}
		const name = `${plugin}.${key}`;
		if (value.some((extensionPoint) => extensionPoint.name === name)) {
			problems.push(
				`extension point ${quote(name)} is declared more than once`,
			);
			continue;
		}
		value.push({ name, schema: candidate.schema, validate });
	}
	return { value, problems };
}

export function readContributions(declared: unknown): ContributionsRead {
	if (declared === undefined) return { value: [], problems: [] };
	if (!Array.isArray(declared))
		return {
			value: [],
			problems: ["contributions must be a list of contributions"],
		};
	const value: DeclaredContribution[] = [];
	const problems: string[] = [];
	for (const [position, candidate] of declared.entries()) {
		const extensionPoint =
			isRecord(candidate) && isRecord(candidate.extensionPoint)
				? candidate.extensionPoint
				: undefined;
		const key =
			extensionPoint === undefined ? undefined : keyOf(extensionPoint);
		if (
			!isRecord(candidate) ||
			extensionPoint === undefined ||
			!isPluginId(extensionPoint.plugin) ||
			key === undefined
		) {
			problems.push(
				`contributions[${position}] must name an extension point by plugin ID and key in camelCase, such as contribute(extensionPoint, value)`,
			);
			continue;
		}
		value.push({
			declaringPlugin: extensionPoint.plugin,
			extensionPoint: `${extensionPoint.plugin}.${key}`,
			value: candidate.value,
		});
	}
	return { value, problems };
}

function keyOf(extensionPoint: Readonly<Record<string, unknown>>) {
	const { name } = extensionPoint;
	return typeof name === "string" &&
		name.length <= MAX_EXTENSION_POINT_KEY_LENGTH &&
		EXTENSION_POINT_KEY.test(name)
		? name
		: undefined;
}

/**
 * Checks the contributions of the active plugins against the schemas of the
 * extension points the active plugins declare. A refused contribution is
 * rejected, one to an extension point no active plugin declares dropped;
 * neither affects the contributing plugin otherwise.
 */
export async function acceptContributions(
	active: readonly ContributingPlugin[],
	check: ContributionCheck,
): Promise<ContributionRegistry> {
	const { logger } = check;
	const declared = new Map<string, DeclaredExtensionPoint>();
	const accepted = new Map<string, AcceptedContributions<unknown>>();
	for (const plugin of active)
		for (const extensionPoint of plugin.extensionPoints) {
			declared.set(extensionPoint.name, extensionPoint);
			accepted.set(extensionPoint.name, {
				schema: extensionPoint.schema,
				contributions: [],
			});
		}
	const activeNames = new Set(active.map((plugin) => plugin.name));
	const contributors = active.toSorted((a, b) =>
		comparePluginIds(a.name, b.name),
	);
	const checks: Promise<CheckedContribution>[] = [];
	for (const { name: plugin, contributions } of contributors)
		for (const contribution of contributions) {
			const extensionPoint = declared.get(contribution.extensionPoint);
			if (extensionPoint === undefined) {
				dropped(plugin, contribution, activeNames, logger);
				continue;
			}
			checks.push(
				checked(plugin, contribution, extensionPoint, check).then(
					(outcome) => ({
						plugin,
						extensionPoint: extensionPoint.name,
						outcome,
					}),
				),
			);
		}
	for (const { plugin, extensionPoint, outcome } of await Promise.all(checks))
		if (outcome.accepted)
			accepted
				.get(extensionPoint)
				?.contributions.push(frozen({ plugin, value: outcome.value }));
	for (const { contributions } of accepted.values())
		Object.freeze(contributions);
	return {
		contributionsTo: async (plugin, extensionPoint) => {
			const name = `${extensionPoint.plugin}.${extensionPoint.name}`;
			const contributions = accepted.get(name);
			if (
				extensionPoint.plugin !== plugin ||
				contributions === undefined ||
				!isAcceptedBy(contributions, extensionPoint)
			)
				throw new UndeclaredExtensionPointError(plugin, name);
			return contributions.contributions;
		},
	};
}

type AcceptedContributions<Contribution> = {
	readonly schema: unknown;
	readonly contributions: AcceptedContribution<Contribution>[];
};

/**
 * Narrows by origin: the kernel accepted the contributions as the output of
 * this very schema, so they have its type without running the schema, and
 * its transforms, a second time. Another object of the same name, such as a
 * copy of an older contract, is not the extension point the plugin declares.
 */
function isAcceptedBy<Contribution>(
	accepted: AcceptedContributions<unknown>,
	extensionPoint: ExtensionPoint<Contribution>,
): accepted is AcceptedContributions<Contribution> {
	return accepted.schema === extensionPoint.schema;
}

export const NO_CONTRIBUTIONS: ContributionRegistry = {
	contributionsTo: async (plugin, extensionPoint) => {
		throw new UndeclaredExtensionPointError(
			plugin,
			`${extensionPoint.plugin}.${extensionPoint.name}`,
		);
	},
};

type CheckedContribution = {
	readonly plugin: string;
	readonly extensionPoint: string;
	readonly outcome: Checked;
};

type Checked =
	| { readonly accepted: true; readonly value: unknown }
	| { readonly accepted: false };

/**
 * Each check of a contribution runs the schema, which is code of the
 * declaring plugin, so it has a deadline like the hooks of a plugin.
 */
export type ContributionCheck = {
	readonly hookTimeout: HookTimeout;
	readonly logger: Logger;
};

async function checked(
	plugin: string,
	contribution: DeclaredContribution,
	extensionPoint: DeclaredExtensionPoint,
	{ hookTimeout, logger }: ContributionCheck,
): Promise<Checked> {
	const rejection = {
		plugin,
		extensionPoint: extensionPoint.name,
		reason: "invalid_contribution",
	};
	const offered = `plugin ${quote(plugin)} contributed a value to the extension point ${quote(extensionPoint.name)} that`;
	try {
		let validation: Validation | undefined;
		const outcome = await runWithin(async () => {
			validation = await extensionPoint.validate(contribution.value);
		}, hookTimeout);
		if (outcome === "timed_out" || validation === undefined) {
			logger.error("contribution rejected", {
				...rejection,
				reason: "contribution_timed_out",
				detail: `${offered} its schema did not finish checking within ${hookTimeout.ms} ms`,
			});
			return { accepted: false };
		}
		if (validation.valid) return { accepted: true, value: validation.value };
		const issues = validation.issues.map(
			(issue) => `${issue.path.join(".") || "(value)"}: ${issue.message}`,
		);
		logger.error("contribution rejected", {
			...rejection,
			detail: `${offered} its schema refuses: ${issues.join("; ")}`,
		});
	} catch (error) {
		const thrown = describeThrown(error);
		logger.error("contribution rejected", {
			...rejection,
			detail: `${offered} its schema could not check (${summarize(thrown)})`,
			error: thrown,
		});
	}
	return { accepted: false };
}

function frozen<Value>(value: Value): Value {
	freezeDeeply(value, new WeakSet());
	return value;
}

function freezeDeeply(value: unknown, seen: WeakSet<object>): void {
	if (typeof value !== "object" || value === null || seen.has(value)) return;
	seen.add(value);
	for (const property of Object.values(value)) freezeDeeply(property, seen);
	if (!ArrayBuffer.isView(value)) Object.freeze(value);
}

function dropped(
	plugin: string,
	contribution: DeclaredContribution,
	activeNames: ReadonlySet<string>,
	logger: Logger,
): void {
	const entry = { plugin, extensionPoint: contribution.extensionPoint };
	if (activeNames.has(contribution.declaringPlugin))
		logger.warn("contribution dropped", {
			...entry,
			reason: "undeclared_extension_point",
		});
	else
		logger.info("contribution dropped", {
			...entry,
			reason: "plugin_not_active",
		});
}
