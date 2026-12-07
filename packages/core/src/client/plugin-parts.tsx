import type { ClientPlugin, LayoutProps } from "@workbench/sdk/client";
import { useMessages } from "@workbench/ui";
import { type ComponentType, Suspense, use, useEffect, useState } from "react";
import { SHELL_MESSAGES } from "./messages.ts";
import { Notice } from "./notice.tsx";
import type { LoadedChunk, PluginChunks } from "./plugin-chunks.ts";

export class MissingPluginCodeError extends Error {
	constructor(chunk: string, id: string) {
		super(`the chunk ${chunk} has no code for "${id}"`);
		this.name = "MissingPluginCodeError";
	}
}

/** The code of one ID in a loaded client part, if the part has it. */
export type PartCode<Code> = {
	readonly id: string;
	readonly of: (code: ClientPlugin) => Code | undefined;
};

function PartNotLoaded() {
	const messages = useMessages(SHELL_MESSAGES);
	return (
		<p role="status" className="text-muted-foreground text-sm">
			{messages.pluginNotLoaded}
		</p>
	);
}

function LayoutNotLoaded() {
	return <Notice text={useMessages(SHELL_MESSAGES).pluginNotLoaded} />;
}

/**
 * A view or region contribution of a plugin: renders nothing until the chunk
 * of the plugin is loaded, then its component, or a notice in its place if
 * the chunk fails or has no component for the ID. Mounting it retries a
 * failed chunk; rendering it again keeps the answer it has.
 */
export function lazyPart(
	chunks: PluginChunks,
	chunk: string,
	part: PartCode<ComponentType>,
): ComponentType {
	const source: LazySource<Record<string, never>> = {
		chunks,
		chunk,
		part,
		NotLoadedNotice: PartNotLoaded,
	};
	return () => {
		// The state outlives a re-render, so only a new mount loads the chunk anew.
		const [loading] = useState(() => {
			chunks.forgetFailure(chunk);
			return chunks.load(chunk);
		});
		return (
			<Suspense fallback={null}>
				<LoadedPart source={source} loading={loading} props={{}} />
			</Suspense>
		);
	};
}

/**
 * The layout of a plugin, or a notice instead of it if its chunk fails. It
 * suspends to the nearest `Suspense` above it while the chunk loads, so the
 * layout and its regions appear in one commit. Showing it again after it was
 * gone retries a failed chunk.
 */
export function lazyLayout(
	chunks: PluginChunks,
	chunk: string,
): ComponentType<LayoutProps> {
	const source: LazySource<LayoutProps> = {
		chunks,
		chunk,
		part: { id: "layout", of: (code) => code.layout ?? undefined },
		NotLoadedNotice: LayoutNotLoaded,
	};
	return (props) => {
		// Suspending discards the state until the first commit, so the layout
		// cannot forget a failure on mount without requesting it in a loop; it
		// forgets it once it is gone instead.
		const [loading] = useState(() => chunks.load(chunk));
		useEffect(() => () => chunks.forgetFailure(chunk), []);
		return <LoadedPart source={source} loading={loading} props={props} />;
	};
}

type LazySource<Props> = {
	readonly chunks: PluginChunks;
	readonly chunk: string;
	readonly part: PartCode<ComponentType<Props>>;
	readonly NotLoadedNotice: ComponentType;
};

function LoadedPart<Props extends object>({
	source: { chunk, part, NotLoadedNotice },
	loading,
	props,
}: {
	readonly source: LazySource<Props>;
	readonly loading: Promise<LoadedChunk>;
	readonly props: Props;
}) {
	const loaded = use(loading);
	const Part = loaded.kind === "loaded" ? part.of(loaded.code) : undefined;
	if (Part === undefined)
		return (
			<NotLoaded
				chunk={chunk}
				error={loaded.kind === "failed" ? loaded.error : null}
				id={part.id}
				NotLoadedNotice={NotLoadedNotice}
			/>
		);
	return <Part {...props} />;
}

function NotLoaded({
	chunk,
	error,
	id,
	NotLoadedNotice,
}: {
	readonly chunk: string;
	readonly error: unknown;
	readonly id: string;
	readonly NotLoadedNotice: ComponentType;
}) {
	useEffect(() => {
		reportError(error ?? new MissingPluginCodeError(chunk, id));
	}, [chunk, error, id]);
	return <NotLoadedNotice />;
}
