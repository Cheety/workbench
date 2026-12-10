import type { WorkspaceId } from "@workbench/sdk/client";
import { Button, Input, Label, useMessages } from "@workbench/ui";
import { type FormEvent, type RefObject, useId, useRef, useState } from "react";
import { MAX_TITLE_LENGTH } from "../object-title.ts";
import { latestRequest } from "./latest-request.ts";
import {
	type FoundObject,
	findMoreLinks,
	findObjectLinks,
	type LinkDirection,
	type LinkedObject,
	type LinkPage,
	type MoreLinks,
	type ObjectLinks,
	searchObjects,
} from "./links-api.ts";
import { SHELL_MESSAGES, type ShellMessages } from "./messages.ts";
import { reportDefect, type Session } from "./session.ts";

type NextLinks =
	| { readonly kind: "end" }
	| { readonly kind: "more"; readonly cursor: string }
	| { readonly kind: "loading"; readonly cursor: string }
	| { readonly kind: "failed"; readonly cursor: string };

type LinkSection = {
	readonly links: readonly LinkedObject[];
	readonly next: NextLinks;
};

export type ObjectLinksState =
	| { readonly kind: "none" }
	| { readonly kind: "loading" }
	| { readonly kind: "failed" }
	| { readonly kind: "unavailable" }
	| {
			readonly kind: "shown";
			readonly object: FoundObject;
			readonly links: LinkSection;
			readonly backlinks: LinkSection;
	  };

function nextOf(page: LinkPage): NextLinks {
	return page.nextCursor === null
		? { kind: "end" }
		: { kind: "more", cursor: page.nextCursor };
}

function stateOf(objectLinks: ObjectLinks): ObjectLinksState {
	switch (objectLinks.kind) {
		case "unavailable":
			return objectLinks;
		case "shown":
			return {
				kind: "shown",
				object: objectLinks.object,
				links: {
					links: objectLinks.links.links,
					next: nextOf(objectLinks.links),
				},
				backlinks: {
					links: objectLinks.backlinks.links,
					next: nextOf(objectLinks.backlinks),
				},
			};
	}
}

function withNext(
	state: ObjectLinksState,
	direction: LinkDirection,
	next: NextLinks,
): ObjectLinksState {
	if (state.kind !== "shown") return state;
	return { ...state, [direction]: { ...state[direction], next } };
}

function withMore(
	state: ObjectLinksState,
	direction: LinkDirection,
	more: MoreLinks,
): ObjectLinksState {
	if (state.kind !== "shown") return state;
	switch (more.kind) {
		case "unavailable":
			return more;
		case "page":
			return {
				...state,
				[direction]: {
					links: [...state[direction].links, ...more.page.links],
					next: nextOf(more.page),
				},
			};
	}
}

type Search =
	| { readonly kind: "none" }
	| { readonly kind: "found"; readonly objects: readonly FoundObject[] }
	| { readonly kind: "failed" };

function linkedObjectText(
	messages: ShellMessages,
	{ type, object }: LinkedObject,
): string {
	return messages.linkedObject
		.replace("{type}", () => type)
		.replace("{title}", () => object.title);
}

function LinkList({
	heading,
	loadMoreLabel,
	section: { links, next },
	onOpen,
	onLoadMore,
}: {
	readonly heading: string;
	readonly loadMoreLabel: string;
	readonly section: LinkSection;
	readonly onOpen: (object: FoundObject) => void;
	readonly onLoadMore: () => void;
}) {
	const messages = useMessages(SHELL_MESSAGES);
	const headingId = useId();
	return (
		<section aria-labelledby={headingId} className="grid gap-1">
			<h4 id={headingId} className="font-medium">
				{heading}
			</h4>
			{links.length === 0 ? (
				<p>{messages.noLinks}</p>
			) : (
				<ul className="grid gap-1">
					{links.map((link) => (
						<li
							key={`${link.type}\n${link.object.plugin}\n${link.object.type}\n${link.object.id}`}
						>
							<Button
								variant="ghost"
								size="sm"
								onClick={() => onOpen(link.object)}
							>
								{linkedObjectText(messages, link)}
							</Button>
						</li>
					))}
				</ul>
			)}
			{next.kind === "failed" ? <p>{messages.linksLoadFailed}</p> : null}
			{next.kind === "end" ? null : (
				<Button
					variant="outline"
					size="sm"
					aria-disabled={next.kind === "loading"}
					onClick={onLoadMore}
				>
					{loadMoreLabel}
				</Button>
			)}
		</section>
	);
}

export type ObjectLinksViewProps = {
	readonly state: ObjectLinksState;
	readonly onOpen: (object: FoundObject) => void;
	readonly onLoadMore: (direction: LinkDirection) => void;
};

export function ObjectLinksView({
	state,
	onOpen,
	onLoadMore,
}: ObjectLinksViewProps) {
	const messages = useMessages(SHELL_MESSAGES);
	switch (state.kind) {
		case "none":
			return null;
		case "loading":
			return <p>{messages.linksLoading}</p>;
		case "failed":
			return <p>{messages.linksLoadFailed}</p>;
		case "unavailable":
			return <p>{messages.objectUnavailable}</p>;
		case "shown":
			return (
				<article className="grid gap-2">
					<h3 className="font-semibold">{state.object.title}</h3>
					<LinkList
						heading={messages.links}
						loadMoreLabel={messages.loadMoreLinks}
						section={state.links}
						onOpen={onOpen}
						onLoadMore={() => onLoadMore("links")}
					/>
					<LinkList
						heading={messages.backlinks}
						loadMoreLabel={messages.loadMoreBacklinks}
						section={state.backlinks}
						onOpen={onOpen}
						onLoadMore={() => onLoadMore("backlinks")}
					/>
				</article>
			);
	}
}

export type LinksDialogProps = {
	readonly dialog: RefObject<HTMLDialogElement | null>;
	readonly session: Session;
	readonly workspace: WorkspaceId;
};

export function LinksDialog({ dialog, session, workspace }: LinksDialogProps) {
	const messages = useMessages(SHELL_MESSAGES);
	const headingId = useId();
	const queryId = useId();
	const [query, setQuery] = useState("");
	const [search, setSearch] = useState<Search>({ kind: "none" });
	const [shown, setShown] = useState<ObjectLinksState>({ kind: "none" });
	const [searches] = useState(latestRequest);
	const [openings] = useState(latestRequest);
	const isOpenedLast = useRef<() => boolean>(() => false);

	const find = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		if (query.trim() === "") return;
		const isLatest = searches.start();
		searchObjects(session, workspace, query).then(
			(objects) => {
				if (isLatest()) setSearch({ kind: "found", objects });
			},
			(error: unknown) => {
				reportDefect(error, reportError);
				if (isLatest()) setSearch({ kind: "failed" });
			},
		);
	};

	const open = (object: FoundObject) => {
		const isLatest = openings.start();
		isOpenedLast.current = isLatest;
		setShown({ kind: "loading" });
		findObjectLinks(session, workspace, object).then(
			(links) => {
				if (isLatest()) setShown(stateOf(links));
			},
			(error: unknown) => {
				reportDefect(error, reportError);
				if (isLatest()) setShown({ kind: "failed" });
			},
		);
	};

	const loadMore = (direction: LinkDirection) => {
		if (shown.kind !== "shown") return;
		const { next } = shown[direction];
		if (next.kind !== "more" && next.kind !== "failed") return;
		const isSameOpening = isOpenedLast.current;
		const { cursor } = next;
		setShown((current) =>
			withNext(current, direction, { kind: "loading", cursor }),
		);
		findMoreLinks(session, workspace, {
			object: shown.object,
			direction,
			cursor,
		}).then(
			(more) => {
				if (isSameOpening())
					setShown((current) => withMore(current, direction, more));
			},
			(error: unknown) => {
				reportDefect(error, reportError);
				if (isSameOpening())
					setShown((current) =>
						withNext(current, direction, { kind: "failed", cursor }),
					);
			},
		);
	};

	return (
		<dialog
			ref={dialog}
			aria-labelledby={headingId}
			onClose={() => {
				searches.start();
				openings.start();
				setSearch({ kind: "none" });
				setShown({ kind: "none" });
			}}
			className="m-auto max-h-[90vh] w-[min(42rem,95vw)] overflow-y-auto rounded-lg border bg-background p-4 text-foreground text-sm shadow-lg backdrop:bg-black/40"
		>
			<h2 id={headingId} className="mb-3 font-semibold">
				{messages.links}
			</h2>
			<form onSubmit={find} className="mb-3 flex flex-wrap items-end gap-2">
				<span className="grid gap-1">
					<Label htmlFor={queryId}>{messages.findObject}</Label>
					<Input
						id={queryId}
						value={query}
						maxLength={MAX_TITLE_LENGTH}
						onChange={(event) => setQuery(event.target.value)}
					/>
				</span>
				<Button type="submit" variant="outline" size="sm">
					{messages.findObjectSubmit}
				</Button>
			</form>
			{search.kind === "failed" ? <p>{messages.linksLoadFailed}</p> : null}
			{search.kind === "found" && search.objects.length === 0 ? (
				<p>{messages.noObjectFound}</p>
			) : null}
			{search.kind === "found" && search.objects.length > 0 ? (
				<ul className="mb-3 grid gap-1">
					{search.objects.map((object) => (
						<li key={`${object.plugin}\n${object.type}\n${object.id}`}>
							<Button variant="ghost" size="sm" onClick={() => open(object)}>
								{object.title}
							</Button>
						</li>
					))}
				</ul>
			) : null}
			<div role="status">
				<ObjectLinksView state={shown} onOpen={open} onLoadMore={loadMore} />
			</div>
			<Button
				className="mt-3"
				variant="ghost"
				onClick={() => dialog.current?.close()}
			>
				{messages.closeLinks}
			</Button>
		</dialog>
	);
}
