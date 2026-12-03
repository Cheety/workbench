import { z } from "zod";
import {
	callOperation,
	type Session,
	UnexpectedResponseError,
} from "./session.ts";

const FOUND_OBJECTS_PAGE_SIZE = 20;

const LINKS_PAGE_SIZE = 100;

const OBJECT_NOT_FOUND = "object_not_found";

const foundObjectSchema = z.object({
	plugin: z.string(),
	type: z.string(),
	id: z.string(),
	title: z.string(),
});

const foundObjectsSchema = z.object({ objects: z.array(foundObjectSchema) });

const linkedObjectSchema = z.object({
	type: z.string(),
	object: foundObjectSchema,
});

const linkPageSchema = z.object({ links: z.array(linkedObjectSchema) });

export type FoundObject = z.infer<typeof foundObjectSchema>;

export type LinkedObject = z.infer<typeof linkedObjectSchema>;

/**
 * The links of an object as the instance answers: shown with the first 100
 * links and backlinks each, or unavailable if the object is no longer
 * registered or belongs to another workspace, which the instance does not
 * tell apart.
 */
export type ObjectLinks =
	| {
			readonly kind: "shown";
			readonly object: FoundObject;
			readonly links: readonly LinkedObject[];
			readonly backlinks: readonly LinkedObject[];
	  }
	| { readonly kind: "unavailable" };

function workspaceOperationPath(workspace: string, operation: string): string {
	return `/api/workspaces/${encodeURIComponent(workspace)}/operations/${operation}`;
}

/** The first objects of the workspace whose title starts with `query`. */
export async function searchObjects(
	session: Session,
	workspace: string,
	query: string,
): Promise<readonly FoundObject[]> {
	const output = await callOperation(
		session,
		workspaceOperationPath(workspace, "core.searchObjects"),
		{ query, limit: FOUND_OBJECTS_PAGE_SIZE, cursor: null },
	);
	return foundObjectsSchema.parse(output).objects;
}

export async function findObjectLinks(
	session: Session,
	workspace: string,
	object: FoundObject,
): Promise<ObjectLinks> {
	const key = { plugin: object.plugin, type: object.type, id: object.id };
	try {
		const [links, backlinks] = await Promise.all([
			callOperation(
				session,
				workspaceOperationPath(workspace, "core.listLinks"),
				{
					object: key,
					limit: LINKS_PAGE_SIZE,
					cursor: null,
				},
			),
			callOperation(
				session,
				workspaceOperationPath(workspace, "core.listBacklinks"),
				{ object: key, type: null, limit: LINKS_PAGE_SIZE, cursor: null },
			),
		]);
		return {
			kind: "shown",
			object,
			links: linkPageSchema.parse(links).links,
			backlinks: linkPageSchema.parse(backlinks).links,
		};
	} catch (error) {
		if (
			error instanceof UnexpectedResponseError &&
			error.problemCode === OBJECT_NOT_FOUND
		)
			return { kind: "unavailable" };
		throw error;
	}
}
