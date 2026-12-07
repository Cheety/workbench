export function Notice({ text }: { readonly text: string }) {
	return (
		<main className="flex min-h-screen items-center justify-center p-4">
			<p role="status">{text}</p>
		</main>
	);
}
