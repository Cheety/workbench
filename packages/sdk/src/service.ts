/**
 * The type of a service, named after the plugin whose contract declares it and
 * a name in PascalCase (`acme/mail.MailSender`). The service type
 * exists only for TypeScript; at runtime the contract is its plugin and name.
 */
export type ServiceContract<Service> = {
	readonly plugin: string;
	readonly name: string;
	readonly "~service"?: Service;
};

export function defineServiceContract<Service>(contract: {
	readonly plugin: string;
	readonly name: string;
}): ServiceContract<Service> {
	return { plugin: contract.plugin, name: contract.name };
}

/** A service a plugin offers: its implementation of a service contract. */
export type ServiceImplementation<Service> = {
	readonly contract: ServiceContract<Service>;
	readonly implementation: Service;
};

export function implementService<Service>(
	contract: ServiceContract<Service>,
	implementation: Service,
): ServiceImplementation<Service> {
	return { contract, implementation };
}

/** A service of an active plugin, as an operation receives it. */
export type ProvidedService<Service> = {
	readonly plugin: string;
	readonly service: Service;
};
