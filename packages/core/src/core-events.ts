import {
	collabDocumentChanged,
	userDeactivated,
	workspaceDeleted,
} from "@workbench/sdk";
import { type EventParticipant, readEvents } from "./event-registry.ts";
import { CORE_OWNER_NAME } from "./owner.ts";

export class InvalidCoreEventsError extends Error {
	constructor(problems: readonly string[]) {
		super(`the events of the core are invalid: ${problems.join("; ")}`);
		this.name = "InvalidCoreEventsError";
	}
}

function readCoreEvents(): EventParticipant {
	const events = readEvents(CORE_OWNER_NAME, [
		collabDocumentChanged,
		userDeactivated,
		workspaceDeleted,
	]);
	if (events.problems.length > 0)
		throw new InvalidCoreEventsError(events.problems);
	return { events: events.value, subscriptions: [] };
}

export const CORE_EVENTS: EventParticipant = readCoreEvents();
