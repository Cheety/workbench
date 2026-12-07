import type { ClientPlugin, LayoutProps } from "@workbench/sdk/client";
import { useMessages } from "@workbench/ui";
import { type ComponentType, Suspense, use, useEffect } from "react";
import { SHELL_MESSAGES } from "./messages.ts";
import { Notice } from "./notice.tsx";
import type { PluginChunks } from "./plugin-chunks.ts";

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
 * the chunk fails or has no component for the ID.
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
	return () => (
		<Suspense fallback={null}>
			<LoadedPart source={source} props={{}} />
		</Suspense>
	);
}

/**
 * The layout of a plugin, or a notice instead of it if its chunk fails. It
 * suspends to the nearest `Suspense` above it while the chunk loads, so the
 * layout and its regions appear in one commit.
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
	return (props) => <LoadedPart source={source} props={props} />;
}

type LazySource<Props> = {
	readonly chunks: PluginChunks;
	readonly chunk: string;
	readonly part: PartCode<ComponentType<Props>>;
	readonly NotLoadedNotice: ComponentType;
};

function LoadedPart<Props extends object>({
	source: { chunks, chunk, part, NotLoadedNotice },
	props,
}: {
	readonly source: LazySource<Props>;
	readonly props: Props;
}) {
	const loaded = use(chunks.load(chunk));
	const Part = loaded.kind === "loaded" ? part.of(loaded.code) : undefined;
	if (Part === undefined)
		return (
			<NotLoaded
				chunks={chunks}
				chunk={chunk}
				error={loaded.kind === "failed" ? loaded.error : null}
				id={part.id}
				NotLoadedNotice={NotLoadedNotice}
			/>
		);
	return <Part {...props} />;
}

function NotLoaded({
	chunks,
	chunk,
	error,
	id,
	NotLoadedNotice,
}: {
	readonly chunks: PluginChunks;
	readonly chunk: string;
	readonly error: unknown;
	readonly id: string;
	readonly NotLoadedNotice: ComponentType;
}) {
	useEffect(() => {
		chunks.forgetFailure(chunk);
		reportError(error ?? new MissingPluginCodeError(chunk, id));
	}, [chunks, chunk, error, id]);
	return <NotLoadedNotice />;
}
