import { Button, Input, Label } from "@workbench/ui";
import { type FormEvent, useId } from "react";
import { filled, type ShellMessages } from "./messages.ts";
import type { AvailablePlugin, Source } from "./plugin-administration-api.ts";

export type PluginSourcesSectionProps = {
	readonly sources: readonly Source[];
	readonly messages: ShellMessages;
	/** Resolves whether the source was added, so the form can clear its URL. */
	readonly onAdd: (url: string) => Promise<boolean>;
	readonly onChangeUrl: (publisher: string, url: string) => void;
	readonly onRemove: (publisher: string) => void;
};

export function PluginSourcesSection({
	sources,
	messages,
	onAdd,
	onChangeUrl,
	onRemove,
}: PluginSourcesSectionProps) {
	const headingId = useId();
	const urlId = useId();

	const add = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const form = event.currentTarget;
		void onAdd(urlIn(form)).then((isAdded) => {
			if (isAdded) form.reset();
		});
	};

	return (
		<section aria-labelledby={headingId} className="grid gap-3">
			<h2 id={headingId} className="font-semibold">
				{messages.sources}
			</h2>
			<p>{messages.sourcesExplained}</p>
			<form onSubmit={add} className="flex flex-wrap items-end gap-2">
				<span className="grid gap-1">
					<Label htmlFor={urlId}>{messages.sourceUrl}</Label>
					<Input
						id={urlId}
						name="url"
						type="url"
						required
						className="w-96 max-w-full"
					/>
				</span>
				<Button type="submit" variant="outline" size="sm">
					{messages.addSource}
				</Button>
			</form>
			{sources.length === 0 ? (
				<p>{messages.noSources}</p>
			) : (
				<>
					<SourcesTable
						sources={sources}
						messages={messages}
						onChangeUrl={onChangeUrl}
						onRemove={onRemove}
					/>
					<AvailablePluginsTable
						plugins={sources.flatMap(({ plugins }) => plugins)}
						messages={messages}
					/>
				</>
			)}
		</section>
	);
}

function SourcesTable({
	sources,
	messages,
	onChangeUrl,
	onRemove,
}: {
	readonly sources: readonly Source[];
	readonly messages: ShellMessages;
	readonly onChangeUrl: (publisher: string, url: string) => void;
	readonly onRemove: (publisher: string) => void;
}) {
	return (
		<table className="w-full border-collapse text-left">
			<caption className="mb-2 text-left font-semibold">
				{messages.sources}
			</caption>
			<thead>
				<tr className="border-b">
					<th scope="col" className="py-1 pr-4">
						{messages.pluginPublisher}
					</th>
					<th scope="col" className="py-1 pr-4">
						{messages.sourceAddress}
					</th>
					<th scope="col" className="py-1">
						{messages.pluginAction}
					</th>
				</tr>
			</thead>
			<tbody>
				{sources.map(({ publisher, url }) => (
					<tr key={publisher} className="border-b">
						<td className="py-1 pr-4">{publisher}</td>
						<td className="break-all py-1 pr-4">{url}</td>
						<td className="py-1">
							<div className="flex flex-wrap items-center gap-2">
								<form
									className="flex flex-wrap items-center gap-2"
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
										aria-label={filled(messages.newSourceUrlNamed, {
											publisher,
										})}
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
								<Button
									variant="outline"
									size="sm"
									aria-label={filled(messages.removeSourceNamed, { publisher })}
									onClick={() => onRemove(publisher)}
								>
									{messages.removeSource}
								</Button>
							</div>
						</td>
					</tr>
				))}
			</tbody>
		</table>
	);
}

function AvailablePluginsTable({
	plugins,
	messages,
}: {
	readonly plugins: readonly AvailablePlugin[];
	readonly messages: ShellMessages;
}) {
	return (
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
					<th scope="col" className="py-1">
						{messages.pluginRequirements}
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
						<td className="py-1">{requirementsText(plugin, messages)}</td>
					</tr>
				))}
			</tbody>
		</table>
	);
}

function urlIn(form: HTMLFormElement): string {
	return String(new FormData(form).get("url") ?? "");
}

function requirementsText(
	{ requires }: AvailablePlugin,
	messages: ShellMessages,
): string {
	const requirements = Object.entries(requires).map(
		([plugin, range]) => `${plugin} ${range}`,
	);
	return requirements.length === 0
		? messages.noPluginRequirements
		: requirements.join(", ");
}
