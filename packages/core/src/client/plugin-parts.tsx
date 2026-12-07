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

type PartLook = {
	readonly Loading: ComponentType;
	readonly NotLoaded: ComponentType;
};

function NothingYet() {
	return null;
}

function PartNotLoaded() {
	const messages = useMessages(SHELL_MESSAGES);
	return (
		<p role="status" className="text-muted-foreground text-sm">
			{messages.pluginNotLoaded}
		</p>
	);
}

function LayoutLoading() {
	return <Notice text={useMessages(SHELL_MESSAGES).loading} />;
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
	return lazyComponent(chunks, chunk, part, {
		Loading: NothingYet,
		NotLoaded: PartNotLoaded,
	});
}

/**
 * The layout of a plugin: shows that the Workbench loads until its chunk is
 * loaded, and a notice instead of the layout if the chunk fails.
 */
export function lazyLayout(
	chunks: PluginChunks,
	chunk: string,
): ComponentType<LayoutProps> {
	return lazyComponent(
		chunks,
		chunk,
		{ id: "layout", of: (code) => code.layout ?? undefined },
		{ Loading: LayoutLoading, NotLoaded: LayoutNotLoaded },
	);
}

type LazySource<Props> = {
	readonly chunks: PluginChunks;
	readonly chunk: string;
	readonly part: PartCode<ComponentType<Props>>;
	readonly look: PartLook;
};

function lazyComponent<Props extends object>(
	chunks: PluginChunks,
	chunk: string,
	part: PartCode<ComponentType<Props>>,
	look: PartLook,
): ComponentType<Props> {
	const source: LazySource<Props> = { chunks, chunk, part, look };
	return (props) => <LazyPart source={source} props={props} />;
}

function LazyPart<Props extends object>({
	source,
	props,
}: {
	readonly source: LazySource<Props>;
	readonly props: Props;
}) {
	return (
		<Suspense fallback={<source.look.Loading />}>
			<LoadedPart source={source} props={props} />
		</Suspense>
	);
}

function LoadedPart<Props extends object>({
	source: { chunks, chunk, part, look },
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
				look={look}
			/>
		);
	return <Part {...props} />;
}

function NotLoaded({
	chunks,
	chunk,
	error,
	id,
	look,
}: {
	readonly chunks: PluginChunks;
	readonly chunk: string;
	readonly error: unknown;
	readonly id: string;
	readonly look: PartLook;
}) {
	useEffect(() => {
		chunks.forgetFailure(chunk);
		reportError(error ?? new MissingPluginCodeError(chunk, id));
	}, [chunks, chunk, error, id]);
	return <look.NotLoaded />;
}
