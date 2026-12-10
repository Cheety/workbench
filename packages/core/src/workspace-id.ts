import { isWorkspaceId } from "@workbench/sdk";
import { z } from "zod";

/** A workspace ID the core reads back: from a row or from its own notification. */
export const workspaceIdSchema = z.string().refine(isWorkspaceId);

/**
 * A workspace ID in the input of an operation. Narrower than `WorkspaceId`:
 * only a UUID of RFC 9562, which is what these inputs accepted before the ID
 * had a type of its own.
 */
export const workspaceIdInputSchema = z.uuid().refine(isWorkspaceId);
