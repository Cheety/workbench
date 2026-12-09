import type { ClientPlugin, LayoutProps } from "@workbench/sdk/client";
import { Button, useMessages } from "@workbench/ui";
import {
	Component,
	type ComponentType,
	type ReactNode,
	Suspense,
	use,
	useEffect,
	useState,
} from "react";
import { SHELL_MESSAGES } from "./messages.ts";
import { Notice } from "./notice.tsx";
import type { LoadedChunk, PluginChunks, ReloadPage } from "./plugin-chunks.ts";

export class MissingPluginCodeError extends Error {
	constructor(chunk: string, id: string) {
		super(`the chunk ${chunk} has no code for "${id}"`);
		this.name = "MissingPluginCodeError";
	}
}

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

class LayoutFailureBoundary extends Component<
	{ readonly children: ReactNode },
	{ readonly hasFailed: boolean }
> {
	override state = { hasFailed: false };

	static getDerivedStateFromError(): { readonly hasFailed: boolean } {
		return { hasFailed: true };
	}

	override componentDidCatch(error: unknown): void {
		reportError(error);
	}

	override render(): ReactNode {
		return this.state.hasFailed ? <LayoutNotLoaded /> : this.props.children;
	}
}

function ReloadOffer({ reloadPage }: { readonly reloadPage: ReloadPage }) {
	const messages = useMessages(SHELL_MESSAGES);
	return (
		<div className="flex flex-wrap items-center gap-2 text-sm">
			<p role="status">{messages.pluginChunkMissing}</p>
			<Button size="sm" onClick={reloadPage}>
				{messages.reloadPage}
			</Button>
		</div>
	);
}

function LayoutChunkMissing({
	reloadPage,
}: {
	readonly reloadPage: ReloadPage;
}) {
	return (
		<main className="flex min-h-screen items-center justify-center p-4">
			<ReloadOffer reloadPage={reloadPage} />
		</main>
	);
}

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
		ChunkMissingNotice: ReloadOffer,
	};
	return () => {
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

export function lazyLayout(
	chunks: PluginChunks,
	chunk: string,
): ComponentType<LayoutProps> {
	const source: LazySource<LayoutProps> = {
		chunks,
		chunk,
		part: { id: "layout", of: (code) => code.layout ?? undefined },
		NotLoadedNotice: LayoutNotLoaded,
		ChunkMissingNotice: LayoutChunkMissing,
	};
	return (props) => {
		const loading = useLayoutChunkLoading(chunks, chunk);
		return (
			<LayoutFailureBoundary>
				<LoadedPart source={source} loading={loading} props={props} />
			</LayoutFailureBoundary>
		);
	};
}

function useLayoutChunkLoading(
	chunks: PluginChunks,
	chunk: string,
): Promise<LoadedChunk> {
	const [loading] = useState(() => chunks.load(chunk));
	// The layout suspends to the shell, which discards its state until the
	// first commit, so forgetting a failure on mount would request the chunk
	// in a loop; it forgets the failure once the layout is gone instead.
	useEffect(() => () => chunks.forgetFailure(chunk), [chunks, chunk]);
	return loading;
}

type LazySource<Props> = {
	readonly chunks: PluginChunks;
	readonly chunk: string;
	readonly part: PartCode<ComponentType<Props>>;
	readonly NotLoadedNotice: ComponentType;
	readonly ChunkMissingNotice: ComponentType<{
		readonly reloadPage: ReloadPage;
	}>;
};

function LoadedPart<Props extends object>({
	source: { chunks, chunk, part, NotLoadedNotice, ChunkMissingNotice },
	loading,
	props,
}: {
	readonly source: LazySource<Props>;
	readonly loading: Promise<LoadedChunk>;
	readonly props: Props;
}) {
	const loaded = use(loading);
	switch (loaded.kind) {
		case "missing":
			return <ChunkMissingNotice reloadPage={chunks.reloadPage} />;
		case "failed":
			return (
				<NotLoaded
					chunk={chunk}
					error={loaded.error}
					id={part.id}
					NotLoadedNotice={NotLoadedNotice}
				/>
			);
		case "loaded": {
			const Part = part.of(loaded.code);
			if (Part === undefined)
				return (
					<NotLoaded
						chunk={chunk}
						error={null}
						id={part.id}
						NotLoadedNotice={NotLoadedNotice}
					/>
				);
			return <PluginPart component={Part} props={props} />;
		}
	}
}

// Takes the part as a prop so that rendering it is visibly not creating a
// component: the part is an export of the loaded chunk and keeps its identity.
function PluginPart<Props extends object>({
	component: Part,
	props,
}: {
	readonly component: ComponentType<Props>;
	readonly props: Props;
}) {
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
	useLoadFailureReported(chunk, error, id);
	return <NotLoadedNotice />;
}

function useLoadFailureReported(
	chunk: string,
	error: unknown,
	id: string,
): void {
	useEffect(() => {
		reportError(error ?? new MissingPluginCodeError(chunk, id));
	}, [chunk, error, id]);
}
