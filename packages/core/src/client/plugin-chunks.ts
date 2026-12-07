import {
	type ClientCommandCode,
	type ClientPlugin,
	type LayoutProps,
	LOCALES,
	type Messages,
	type OperationCommandCode,
} from "@workbench/sdk/client";
import type { ComponentType } from "react";
import { z } from "zod";
import { isRecord } from "../is-record.ts";

/** Loads the module at the path of a chunk, as `import(chunk)` does. */
export type LoadChunk = (chunk: string) => Promise<unknown>;

export type LoadedChunk =
	| { readonly kind: "loaded"; readonly code: ClientPlugin }
	| { readonly kind: "failed"; readonly error: unknown };

export class InvalidClientPluginError extends Error {
	constructor(chunk: string) {
		super(`the chunk ${chunk} exports no client plugin`);
		this.name = "InvalidClientPluginError";
	}
}

function isComponent(value: unknown): boolean {
	return (
		typeof value === "function" || (isRecord(value) && "$$typeof" in value)
	);
}

function component<Props>() {
	return z.custom<ComponentType<Props>>(isComponent);
}

function isFunction(value: unknown): boolean {
	return typeof value === "function";
}

const clientPluginSchema = z.object({
	messages: z.record(z.enum(LOCALES), z.record(z.string(), z.string())),
	views: z.record(z.string(), component<Record<string, never>>()),
	commands: z.record(
		z.string(),
		z.union([
			z.object({
				input: z.custom<OperationCommandCode<Messages>["input"]>(isFunction),
			}),
			z.object({
				run: z.custom<ClientCommandCode["run"]>(isFunction),
			}),
		]),
	),
	contributions: z.record(z.string(), component<Record<string, never>>()),
	layout: component<LayoutProps>().nullable(),
});

/**
 * The chunks with the code of the client parts, each loaded at most once at a
 * time. A loaded chunk stays; a failed load stays as the answer, so a view
 * that shows it renders the same each time, until `forgetFailure` lets the
 * next `load` request the chunk again.
 */
export class PluginChunks {
	readonly #loadChunk: LoadChunk;
	readonly #loads = new Map<string, Promise<LoadedChunk>>();
	readonly #failed = new Set<string>();

	constructor(loadChunk: LoadChunk) {
		this.#loadChunk = loadChunk;
	}

	load(chunk: string): Promise<LoadedChunk> {
		const known = this.#loads.get(chunk);
		if (known !== undefined) return known;
		const loading = this.#request(chunk);
		this.#loads.set(chunk, loading);
		return loading;
	}

	forgetFailure(chunk: string): void {
		if (this.#failed.delete(chunk)) this.#loads.delete(chunk);
	}

	async #request(chunk: string): Promise<LoadedChunk> {
		try {
			const module = await this.#loadChunk(chunk);
			const code = clientPluginSchema.safeParse(
				isRecord(module) ? module.default : undefined,
			);
			if (!code.success) throw new InvalidClientPluginError(chunk);
			return { kind: "loaded", code: code.data };
		} catch (error) {
			this.#failed.add(chunk);
			return { kind: "failed", error };
		}
	}
}
