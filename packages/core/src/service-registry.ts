import type {
	ProvidedService,
	ServiceContract,
	ServiceImplementation,
} from "@workbench/sdk";
import { isRecord } from "./is-record.ts";
import { comparePluginIds, isPluginId } from "./plugin-id.ts";
import { quote } from "./quote.ts";

const SERVICE_CONTRACT_NAME = /^[A-Z][A-Za-z0-9]*$/;

const MAX_SERVICE_CONTRACT_NAME_LENGTH = 64;

export type RegisteredService = {
	readonly plugin: string;
	readonly offered: ServiceImplementation<unknown>;
};

export type ServicesRead = {
	readonly value: readonly RegisteredService[];
	readonly problems: readonly string[];
};

export type ServiceRegistry = {
	/**
	 * The services of the active plugins that implement the contract, ordered
	 * by plugin ID.
	 */
	implementationsOf<Service>(
		contract: ServiceContract<Service>,
	): readonly ProvidedService<Service>[];
};

export function readServices(plugin: string, declared: unknown): ServicesRead {
	if (declared === undefined) return { value: [], problems: [] };
	if (!Array.isArray(declared))
		return { value: [], problems: ["services must be a list of services"] };
	const value: RegisteredService[] = [];
	const problems: string[] = [];
	for (const [position, candidate] of declared.entries()) {
		const offered = readService(candidate);
		if (offered === undefined) {
			problems.push(
				`services[${position}] must implement a service contract, with an object as its implementation, such as implementService(contract, { … }); the contract names a plugin ID and a name in PascalCase of at most ${MAX_SERVICE_CONTRACT_NAME_LENGTH} characters`,
			);
			continue;
		}
		const name = contractName(offered.contract);
		if (value.some(({ offered }) => contractName(offered.contract) === name)) {
			problems.push(
				`service contract ${quote(name)} is implemented more than once`,
			);
			continue;
		}
		value.push({ plugin, offered });
	}
	return { value, problems };
}

function readService(
	candidate: unknown,
): ServiceImplementation<unknown> | undefined {
	if (!isRecord(candidate) || !isRecord(candidate.contract)) return undefined;
	const { plugin, name } = candidate.contract;
	const { implementation } = candidate;
	if (
		!isPluginId(plugin) ||
		typeof name !== "string" ||
		name.length > MAX_SERVICE_CONTRACT_NAME_LENGTH ||
		!SERVICE_CONTRACT_NAME.test(name) ||
		typeof implementation !== "object" ||
		implementation === null
	)
		return undefined;
	return {
		contract: { plugin, name },
		implementation: Object.freeze(implementation),
	};
}

export function registerServices(
	services: readonly RegisteredService[],
): ServiceRegistry {
	const ordered = services.toSorted((a, b) =>
		comparePluginIds(a.plugin, b.plugin),
	);
	return {
		implementationsOf: (contract) =>
			ordered.flatMap(({ plugin, offered }) =>
				isImplementationOf(offered, contract)
					? [{ plugin, service: offered.implementation }]
					: [],
			),
	};
}

export const NO_SERVICES: ServiceRegistry = registerServices([]);

/**
 * Narrows by the name of the contract: TypeScript checked the implementation
 * against the contract where the offering plugin named it, and nothing can
 * check a service's type at runtime.
 */
function isImplementationOf<Service>(
	offered: ServiceImplementation<unknown>,
	contract: ServiceContract<Service>,
): offered is ServiceImplementation<Service> {
	return contractName(offered.contract) === contractName(contract);
}

function contractName(contract: ServiceContract<unknown>): string {
	return `${contract.plugin}.${contract.name}`;
}
