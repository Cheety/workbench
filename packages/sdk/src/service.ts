/**
 * Identifies a service type in a plugin's contract: `plugin` is the declaring
 * plugin's ID and `name` is ASCII PascalCase of at most 64 characters (such as
 * `"MailSender"`). Multiple active plugins may implement the same contract at
 * once.
 */
export type ServiceContract<Service> = {
	readonly plugin: string;
	readonly name: string;
	readonly "~service"?: Service;
};

/**
 * Names the service a plugin offers. `Service` is the type its implementation
 * must have; without it the contract is of `never`, which no implementation
 * and no consumer satisfies.
 */
export function defineServiceContract<Service = never>(contract: {
	readonly plugin: string;
	readonly name: string;
}): ServiceContract<Service> {
	return { plugin: contract.plugin, name: contract.name };
}

export type ServiceImplementation<Service> = {
	readonly contract: ServiceContract<Service>;
	readonly implementation: Service;
};

/**
 * Pairs a `ServiceContract` with its implementation object (which must be a
 * non-null object and is frozen at load). A plugin may implement a given
 * contract at most once in `PluginDefinition.services`.
 */
export function implementService<Service>(
	contract: ServiceContract<Service>,
	implementation: NoInfer<Service>,
): ServiceImplementation<Service> {
	return { contract, implementation };
}

export type ProvidedService<Service> = {
	readonly plugin: string;
	readonly service: Service;
};
