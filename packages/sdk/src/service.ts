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
