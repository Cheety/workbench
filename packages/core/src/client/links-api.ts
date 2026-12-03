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

const linkPageSchema = z.object({
	links: z.array(linkedObjectSchema),
	nextCursor: z.string().nullable(),
});

export type FoundObject = z.infer<typeof foundObjectSchema>;

export type LinkedObject = z.infer<typeof linkedObjectSchema>;

export type LinkPage = z.infer<typeof linkPageSchema>;

export type LinkDirection = "links" | "backlinks";

export type ObjectLinks =
	| {
			readonly kind: "shown";
			readonly object: FoundObject;
			readonly links: LinkPage;
			readonly backlinks: LinkPage;
	  }
	| { readonly kind: "unavailable" };

export type MoreLinks =
	| { readonly kind: "page"; readonly page: LinkPage }
	| { readonly kind: "unavailable" };

type LinkPageQuery = {
	readonly object: FoundObject;
	readonly direction: LinkDirection;
	readonly cursor: string | null;
};

export type LinkPageRequest = LinkPageQuery & { readonly cursor: string };

function workspaceOperationPath(workspace: string, operation: string): string {
	return `/api/workspaces/${encodeURIComponent(workspace)}/operations/${operation}`;
}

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

async function listLinkPage(
	session: Session,
	workspace: string,
	{ object, direction, cursor }: LinkPageQuery,
): Promise<LinkPage> {
	const key = { plugin: object.plugin, type: object.type, id: object.id };
	const page = { limit: LINKS_PAGE_SIZE, cursor };
	const calls: Record<LinkDirection, () => Promise<unknown>> = {
		links: () =>
			callOperation(
				session,
				workspaceOperationPath(workspace, "core.listLinks"),
				{ object: key, ...page },
			),
		backlinks: () =>
			callOperation(
				session,
				workspaceOperationPath(workspace, "core.listBacklinks"),
				{ object: key, type: null, ...page },
			),
	};
	return linkPageSchema.parse(await calls[direction]());
}

function isObjectNotFound(error: unknown): boolean {
	return (
		error instanceof UnexpectedResponseError &&
		error.problemCode === OBJECT_NOT_FOUND
	);
}

export async function findObjectLinks(
	session: Session,
	workspace: string,
	object: FoundObject,
): Promise<ObjectLinks> {
	try {
		const [links, backlinks] = await Promise.all([
			listLinkPage(session, workspace, {
				object,
				direction: "links",
				cursor: null,
			}),
			listLinkPage(session, workspace, {
				object,
				direction: "backlinks",
				cursor: null,
			}),
		]);
		return { kind: "shown", object, links, backlinks };
	} catch (error) {
		if (isObjectNotFound(error)) return { kind: "unavailable" };
		throw error;
	}
}

export async function findMoreLinks(
	session: Session,
	workspace: string,
	request: LinkPageRequest,
): Promise<MoreLinks> {
	try {
		return {
			kind: "page",
			page: await listLinkPage(session, workspace, request),
		};
	} catch (error) {
		if (isObjectNotFound(error)) return { kind: "unavailable" };
		throw error;
	}
}
