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

export type LoadChunk = (chunk: string) => Promise<unknown>;

/** Answers with the HTTP status the instance gives for the chunk now, bypassing every cache. */
export type RequestChunkStatus = (chunk: string) => Promise<number>;

/** Loads the page anew, and with it the chunks of the current release. */
export type ReloadPage = () => void;

/**
 * `missing`: the instance answers 404 for the chunk, as for a tab left open
 * over a new release whose plugins have other chunks; only a reload helps.
 * `failed`: any other failure, such as the network or the code of the chunk.
 */
export type LoadedChunk =
	| { readonly kind: "loaded"; readonly code: ClientPlugin }
	| { readonly kind: "missing"; readonly error: unknown }
	| { readonly kind: "failed"; readonly error: unknown };

const NOT_FOUND = 404;

export const requestChunkStatusFromInstance: RequestChunkStatus = async (
	chunk,
) => (await fetch(chunk, { method: "HEAD", cache: "no-store" })).status;

/** The instance no longer has the chunk, as after a release; no defect, a reload helps. */
export class MissingChunkError extends Error {
	constructor(chunk: string, cause: unknown) {
		super(`the instance no longer has the chunk ${chunk}`, { cause });
		this.name = "MissingChunkError";
	}
}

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

export class PluginChunks {
	readonly #loadChunk: LoadChunk;
	readonly #requestStatus: RequestChunkStatus;
	readonly reloadPage: ReloadPage;
	readonly #loads = new Map<string, Promise<LoadedChunk>>();
	readonly #failed = new Set<string>();

	constructor(
		loadChunk: LoadChunk,
		requestStatus: RequestChunkStatus,
		reloadPage: ReloadPage,
	) {
		this.#loadChunk = loadChunk;
		this.#requestStatus = requestStatus;
		this.reloadPage = reloadPage;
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
		let module: unknown;
		try {
			module = await this.#loadChunk(chunk);
		} catch (error) {
			this.#failed.add(chunk);
			return (await this.#isMissing(chunk))
				? { kind: "missing", error }
				: { kind: "failed", error };
		}
		const code = clientPluginSchema.safeParse(
			isRecord(module) ? module.default : undefined,
		);
		if (code.success) return { kind: "loaded", code: code.data };
		this.#failed.add(chunk);
		return { kind: "failed", error: new InvalidClientPluginError(chunk) };
	}

	async #isMissing(chunk: string): Promise<boolean> {
		try {
			return (await this.#requestStatus(chunk)) === NOT_FOUND;
		} catch {
			// Only a 404 proves the chunk missing; a failed check leaves the import error as the failure.
			return false;
		}
	}
}
