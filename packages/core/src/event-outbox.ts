import {
	type EventDefinition,
	eventName,
	type Sql,
	type WorkspaceId,
} from "@workbench/sdk";
import type { EventRegistry } from "./event-registry.ts";
import { quote } from "./quote.ts";
import type { ValidationIssue } from "./schema-validation.ts";
import { storedPayloadOf } from "./stored-payload.ts";

export class UndeclaredEventError extends Error {
	constructor(publisher: string, event: string) {
		super(
			`${quote(publisher)} published the event ${quote(event)}, which it does not declare among its events`,
		);
		this.name = "UndeclaredEventError";
	}
}

export class InvalidEventPayloadError extends Error {
	readonly issues: readonly ValidationIssue[];

	constructor(event: string, issues: readonly ValidationIssue[]) {
		super(
			`the payload of the event ${quote(event)} does not match its payload schema`,
		);
		this.name = "InvalidEventPayloadError";
		this.issues = issues;
	}
}

export type EventPublication = {
	readonly id: string;
	readonly publisher: string;
	readonly definition: EventDefinition<unknown>;
	readonly payload: unknown;
	readonly occurredAt: Date;
	readonly workspace: WorkspaceId;
};

export type EventOccurrence = {
	readonly id: string;
	readonly workspace: WorkspaceId;
};

export type EventPublicationInWorkspaces = Omit<
	EventPublication,
	"id" | "workspace"
> & {
	readonly occurrences: readonly EventOccurrence[];
};

export function recordEvent(
	transaction: Sql,
	events: EventRegistry,
	{ id, workspace, ...publication }: EventPublication,
): Promise<void> {
	return recordEventInWorkspaces(transaction, events, {
		...publication,
		occurrences: [{ id, workspace }],
	});
}

export function recordEventInWorkspaces(
	transaction: Sql,
	events: EventRegistry,
	publication: EventPublicationInWorkspaces,
): Promise<void> {
	return insertEvent(transaction, events, {
		publication,
		isDeliveredTo: () => true,
	});
}

export function recordEventFor(
	transaction: Sql,
	events: EventRegistry,
	{ id, workspace, ...publication }: EventPublication,
	subscriber: string,
): Promise<void> {
	return insertEvent(transaction, events, {
		publication: { ...publication, occurrences: [{ id, workspace }] },
		isDeliveredTo: (candidate) => candidate === subscriber,
	});
}

async function insertEvent(
	transaction: Sql,
	events: EventRegistry,
	{
		publication,
		isDeliveredTo,
	}: {
		readonly publication: EventPublicationInWorkspaces;
		readonly isDeliveredTo: (subscriber: string) => boolean;
	},
): Promise<void> {
	const name = eventName(publication.definition);
	const event = events.findEvent(name);
	if (
		event === undefined ||
		publication.definition.plugin !== publication.publisher
	)
		throw new UndeclaredEventError(publication.publisher, name);
	const payload = await storedPayloadOf(
		publication.payload,
		event.validatePayload,
	);
	if (!payload.valid) throw new InvalidEventPayloadError(name, payload.issues);
	const occurrences = JSON.stringify(
		publication.occurrences.map(({ id, workspace }) => ({
			id,
			workspace_id: workspace,
		})),
	);
	const ids = JSON.stringify(publication.occurrences.map(({ id }) => id));
	const subscribers = JSON.stringify(
		events.subscribersOf(name).filter(isDeliveredTo),
	);
	await transaction`
		INSERT INTO core.events (id, name, version, occurred_at, workspace_id, payload)
		SELECT occurrence.id, ${name}, ${event.version}, ${publication.occurredAt}, occurrence.workspace_id, ${payload.json}::text::jsonb
		FROM ROWS FROM (
			jsonb_to_recordset(${occurrences}::text::jsonb) AS (id uuid, workspace_id uuid)
		) WITH ORDINALITY AS occurrence(id, workspace_id, position)
		ORDER BY occurrence.position`;
	await transaction`
		INSERT INTO core.event_deliveries (event_id, event_sequence, subscriber, next_attempt_at)
		SELECT e.id, e.sequence, subscriber, ${publication.occurredAt}
		FROM core.events e
		CROSS JOIN jsonb_array_elements_text(${subscribers}::text::jsonb) AS subscriber
		WHERE e.id IN (SELECT jsonb_array_elements_text(${ids}::text::jsonb)::uuid)`;
}
