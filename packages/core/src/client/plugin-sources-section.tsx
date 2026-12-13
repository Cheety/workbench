import { Button, Input, Label } from "@workbench/ui";
import { type FormEvent, useId, useRef, useState } from "react";
import type { OfferedPlugin } from "./install-plugin-dialog.tsx";
import { filled, type ShellMessages } from "./messages.ts";
import type { AvailablePlugin, Source } from "./plugin-administration-api.ts";
import {
	addSourceProblemText,
	changeSourcesProblemText,
	type SourceAccess,
} from "./source-problems.ts";
import {
	FieldErrorIcon,
	GlobeIcon,
	LockIcon,
	PendingSpinner,
} from "./source-symbols.tsx";
import {
	isSourceToken,
	MAX_SOURCE_TOKEN_LENGTH,
	takeSourceToken,
} from "./source-token.ts";

/**
 * What the section says about the last change of the sources. It never holds
 * a token: `access` only tells whether one was sent.
 */
export type SourcesNotice =
	| { readonly kind: "none" }
	| { readonly kind: "adding"; readonly access: SourceAccess }
	| {
			readonly kind: "added";
			readonly publisher: string;
			readonly access: SourceAccess;
	  }
	| {
			readonly kind: "add_failed";
			readonly problemCode: string | null;
			readonly access: SourceAccess;
	  }
	| { readonly kind: "change_failed"; readonly problemCode: string | null }
	| { readonly kind: "token_changed"; readonly publisher: string };

export const NO_SOURCES_NOTICE: SourcesNotice = { kind: "none" };

type NoticeText = { readonly role: "status" | "alert"; readonly text: string };

export function sourcesNoticeText(
	notice: SourcesNotice,
	messages: ShellMessages,
): NoticeText | null {
	switch (notice.kind) {
		case "none":
			return null;
		case "adding":
			return {
				role: "status",
				text:
					notice.access === "private"
						? messages.sourceAddingWithTokenStatus
						: messages.sourceAddingStatus,
			};
		case "added":
			return {
				role: "status",
				text: filled(
					notice.access === "private"
						? messages.privateSourceAdded
						: messages.sourceAdded,
					{ publisher: notice.publisher },
				),
			};
		case "add_failed":
			return {
				role: "alert",
				text: addSourceProblemText(notice.problemCode, notice.access, messages),
			};
		case "change_failed":
			return {
				role: "alert",
				text: changeSourcesProblemText(notice.problemCode, messages),
			};
		case "token_changed":
			return {
				role: "status",
				text: filled(messages.sourceTokenChanged, {
					publisher: notice.publisher,
				}),
			};
	}
}

export type PluginSourcesSectionProps = {
	readonly sources: readonly Source[];
	readonly installedPlugins: ReadonlySet<string>;
	readonly messages: ShellMessages;
	readonly notice: SourcesNotice;
	/** Adds the source at `url`, private with `token`; resolves whether it is added. */
	readonly onAdd: (url: string, token: string | null) => Promise<boolean>;
	readonly onInstall: (plugin: OfferedPlugin) => void;
	readonly onChangeUrl: (publisher: string, url: string) => void;
	readonly onChangeToken: (source: Source) => void;
	readonly onRemove: (publisher: string) => void;
};

export function PluginSourcesSection({
	sources,
	installedPlugins,
	messages,
	notice,
	onAdd,
	onInstall,
	onChangeUrl,
	onChangeToken,
	onRemove,
}: PluginSourcesSectionProps) {
	const headingId = useId();
	const shown = sourcesNoticeText(notice, messages);

	return (
		<section aria-labelledby={headingId} className="grid gap-3">
			<h2 id={headingId} className="font-semibold">
				{messages.sources}
			</h2>
			<p>{messages.sourcesExplained}</p>
			<AddSourceForm messages={messages} onAdd={onAdd} />
			<div>
				<div role="status">
					{shown?.role === "status" ? <p>{shown.text}</p> : null}
				</div>
				<div role="alert">
					{shown?.role === "alert" ? (
						<p className="flex gap-1.5 text-destructive">
							<FieldErrorIcon />
							<span>{shown.text}</span>
						</p>
					) : null}
				</div>
			</div>
			{sources.length === 0 ? (
				<p>{messages.noSources}</p>
			) : (
				<>
					<SourcesList
						sources={sources}
						messages={messages}
						onChangeUrl={onChangeUrl}
						onChangeToken={onChangeToken}
						onRemove={onRemove}
					/>
					<AvailablePluginsTable
						plugins={sources.flatMap(({ plugins }) => plugins)}
						installedPlugins={installedPlugins}
						messages={messages}
						onInstall={onInstall}
					/>
				</>
			)}
		</section>
	);
}

/** Stands in for the sources while the page loads, so they do not push the page down. */
export function SourcesSkeleton() {
	return (
		<div aria-hidden="true" className="grid gap-3">
			<div className="h-5 w-24 rounded bg-muted motion-safe:animate-pulse" />
			<div className="h-16 rounded bg-muted motion-safe:animate-pulse" />
			<div className="h-24 rounded bg-muted motion-safe:animate-pulse" />
		</div>
	);
}

type TokenField = "unchecked" | "invalid";

function AddSourceForm({
	messages,
	onAdd,
}: {
	readonly messages: ShellMessages;
	readonly onAdd: (url: string, token: string | null) => Promise<boolean>;
}) {
	const urlId = useId();
	const tokenId = useId();
	const tokenHintId = useId();
	const tokenErrorId = useId();
	const tokenInput = useRef<HTMLInputElement>(null);
	const [tokenField, setTokenField] = useState<TokenField>("unchecked");
	const [isAdding, setIsAdding] = useState(false);
	const isTokenInvalid = tokenField === "invalid";

	const add = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		if (isAdding) return;
		const form = event.currentTarget;
		const url = urlIn(form);
		const token = takeSourceToken(tokenInput.current);
		if (token !== null && !isSourceToken(token)) {
			setTokenField("invalid");
			tokenInput.current?.focus();
			return;
		}
		setTokenField("unchecked");
		setIsAdding(true);
		void onAdd(url, token).then((isAdded) => {
			setIsAdding(false);
			if (isAdded) form.reset();
		});
	};

	return (
		<form
			onSubmit={add}
			aria-busy={isAdding}
			className="grid gap-x-3 gap-y-1 md:grid-cols-[1fr_1fr_auto]"
		>
			<Label htmlFor={urlId} className="md:col-start-1 md:row-start-1">
				{messages.sourceUrl}
			</Label>
			<Input
				id={urlId}
				name="url"
				type="url"
				required
				readOnly={isAdding}
				aria-disabled={isAdding}
				className="read-only:opacity-50 md:col-start-1 md:row-start-2"
			/>
			<Label
				htmlFor={tokenId}
				className="mt-2 md:col-start-2 md:row-start-1 md:mt-0"
			>
				{messages.sourceToken}
			</Label>
			<Input
				ref={tokenInput}
				id={tokenId}
				name="token"
				type="password"
				autoComplete="new-password"
				spellCheck={false}
				autoCapitalize="off"
				maxLength={MAX_SOURCE_TOKEN_LENGTH}
				readOnly={isAdding}
				aria-disabled={isAdding}
				aria-invalid={isTokenInvalid}
				aria-describedby={
					isTokenInvalid ? `${tokenErrorId} ${tokenHintId}` : tokenHintId
				}
				onChange={() => setTokenField("unchecked")}
				className="read-only:opacity-50 md:col-start-2 md:row-start-2"
			/>
			<div className="grid gap-1 md:col-start-2 md:row-start-3">
				{isTokenInvalid ? (
					<p id={tokenErrorId} className="flex gap-1.5 text-destructive">
						<FieldErrorIcon />
						<span>{messages.sourceTokenInvalid}</span>
					</p>
				) : null}
				<p id={tokenHintId} className="text-muted-foreground">
					{messages.sourceTokenHint}
				</p>
			</div>
			<Button
				type="submit"
				variant="outline"
				aria-disabled={isAdding}
				className="mt-2 w-full aria-disabled:opacity-50 md:col-start-3 md:row-start-2 md:mt-0 md:w-auto"
			>
				{isAdding ? (
					<>
						<PendingSpinner />
						{messages.sourceAdding}
					</>
				) : (
					messages.addSource
				)}
			</Button>
		</form>
	);
}

function SourcesList({
	sources,
	messages,
	onChangeUrl,
	onChangeToken,
	onRemove,
}: {
	readonly sources: readonly Source[];
	readonly messages: ShellMessages;
	readonly onChangeUrl: (publisher: string, url: string) => void;
	readonly onChangeToken: (source: Source) => void;
	readonly onRemove: (publisher: string) => void;
}) {
	return (
		<ul className="grid gap-2">
			{sources.map((source) => (
				<SourceItem
					key={source.publisher}
					source={source}
					messages={messages}
					onChangeUrl={onChangeUrl}
					onChangeToken={onChangeToken}
					onRemove={onRemove}
				/>
			))}
		</ul>
	);
}

function SourceItem({
	source,
	messages,
	onChangeUrl,
	onChangeToken,
	onRemove,
}: {
	readonly source: Source;
	readonly messages: ShellMessages;
	readonly onChangeUrl: (publisher: string, url: string) => void;
	readonly onChangeToken: (source: Source) => void;
	readonly onRemove: (publisher: string) => void;
}) {
	const { publisher, url, hasToken } = source;
	return (
		<li className="grid min-w-0 gap-2 rounded-md border p-3">
			<div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
				<h3 className="break-all font-semibold">{publisher}</h3>
				<SourceAccessText hasToken={hasToken} messages={messages} />
			</div>
			<dl className="grid min-w-0 gap-0.5">
				<dt className="text-muted-foreground">{messages.sourceAddress}</dt>
				<dd className="break-all font-mono">{url}</dd>
			</dl>
			<div className="grid gap-2 md:flex md:flex-wrap md:items-center md:justify-between">
				<form
					className="flex min-w-0 flex-wrap items-center gap-2 md:flex-1 md:flex-nowrap"
					onSubmit={(event) => {
						event.preventDefault();
						onChangeUrl(publisher, urlIn(event.currentTarget));
					}}
				>
					<Input
						key={url}
						name="url"
						type="url"
						required
						defaultValue={url}
						aria-label={filled(messages.newSourceUrlNamed, { publisher })}
						className="min-w-0 flex-1 basis-48"
					/>
					<Button
						type="submit"
						variant="outline"
						size="sm"
						aria-label={filled(messages.changeSourceUrlNamed, {
							publisher,
						})}
					>
						{messages.changeSourceUrl}
					</Button>
				</form>
				<div className="flex flex-wrap gap-2">
					<Button
						variant="outline"
						size="sm"
						aria-label={filled(
							hasToken
								? messages.changeSourceTokenNamed
								: messages.setSourceTokenNamed,
							{ publisher },
						)}
						onClick={() => onChangeToken(source)}
					>
						{hasToken ? messages.changeSourceToken : messages.setSourceToken}
					</Button>
					<Button
						variant="outline"
						size="sm"
						aria-label={filled(messages.removeSourceNamed, { publisher })}
						onClick={() => onRemove(publisher)}
					>
						{messages.removeSource}
					</Button>
				</div>
			</div>
		</li>
	);
}

function SourceAccessText({
	hasToken,
	messages,
}: {
	readonly hasToken: boolean;
	readonly messages: ShellMessages;
}) {
	return (
		<p
			className={
				hasToken
					? "flex items-center gap-1.5"
					: "flex items-center gap-1.5 text-muted-foreground"
			}
		>
			<span className="sr-only">{messages.sourceAccess}</span>
			{hasToken ? <LockIcon /> : <GlobeIcon />}
			<span>{hasToken ? messages.sourcePrivate : messages.sourcePublic}</span>
		</p>
	);
}

function AvailablePluginsTable({
	plugins,
	installedPlugins,
	messages,
	onInstall,
}: {
	readonly plugins: readonly AvailablePlugin[];
	readonly installedPlugins: ReadonlySet<string>;
	readonly messages: ShellMessages;
	readonly onInstall: (plugin: OfferedPlugin) => void;
}) {
	return (
		<div className="max-w-full overflow-x-auto">
			<table className="w-full border-collapse text-left">
				<caption className="mb-2 text-left font-semibold">
					{messages.availablePlugins}
				</caption>
				<thead>
					<tr className="border-b">
						<th scope="col" className="py-1 pr-4">
							{messages.pluginPublisher}
						</th>
						<th scope="col" className="py-1 pr-4">
							{messages.pluginName}
						</th>
						<th scope="col" className="py-1 pr-4">
							{messages.pluginVersion}
						</th>
						<th scope="col" className="py-1 pr-4">
							{messages.pluginDescription}
						</th>
						<th scope="col" className="py-1 pr-4">
							{messages.pluginRequirements}
						</th>
						<th scope="col" className="py-1 pr-4">
							{messages.pluginOptionalDependencies}
						</th>
						<th scope="col" className="py-1">
							{messages.pluginAction}
						</th>
					</tr>
				</thead>
				<tbody>
					{plugins.map((plugin) => (
						<tr key={`${plugin.plugin}@${plugin.version}`} className="border-b">
							<td className="py-1 pr-4">{plugin.publisher}</td>
							<td className="py-1 pr-4">{plugin.name}</td>
							<td className="py-1 pr-4">{plugin.version}</td>
							<td className="py-1 pr-4">
								{plugin.description ?? messages.noPluginDescription}
							</td>
							<td className="py-1 pr-4">
								{pluginRangesText(
									plugin.requires,
									messages.noPluginRequirements,
								)}
							</td>
							<td className="py-1 pr-4">
								{pluginRangesText(plugin.optional, messages.noOptionalPlugins)}
							</td>
							<td className="py-1">
								<InstallAction
									plugin={plugin}
									isInstalled={installedPlugins.has(plugin.plugin)}
									messages={messages}
									onInstall={onInstall}
								/>
							</td>
						</tr>
					))}
				</tbody>
			</table>
		</div>
	);
}

function InstallAction({
	plugin,
	isInstalled,
	messages,
	onInstall,
}: {
	readonly plugin: AvailablePlugin;
	readonly isInstalled: boolean;
	readonly messages: ShellMessages;
	readonly onInstall: (plugin: OfferedPlugin) => void;
}) {
	if (isInstalled) return messages.pluginInstalledMark;
	const { digest } = plugin;
	if (digest === null) return messages.pluginOfferOutdated;
	return (
		<Button
			variant="outline"
			size="sm"
			aria-label={filled(messages.installPluginNamed, {
				plugin: plugin.plugin,
				version: plugin.version,
			})}
			onClick={() => onInstall({ ...plugin, digest })}
		>
			{messages.installPlugin}
		</Button>
	);
}

function urlIn(form: HTMLFormElement): string {
	return String(new FormData(form).get("url") ?? "");
}

function pluginRangesText(
	ranges: Readonly<Record<string, string>>,
	none: string,
): string {
	const named = Object.entries(ranges).map(
		([plugin, range]) => `${plugin} ${range}`,
	);
	return named.length === 0 ? none : named.join(", ");
}
