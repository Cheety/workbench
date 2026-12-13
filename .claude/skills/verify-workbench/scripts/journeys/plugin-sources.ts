import { readFileSync } from "node:fs";
import type { Harness, Journey, Locator, Page } from "../drive.ts";

/**
 * A plugin source on 127.0.0.1 inside the journey's own process, started and stopped per viewport.
 * It stands in for a forge release (an external system): `public` answers everyone, `private` only
 * `Authorization: Bearer <one of tokens>` and 401 otherwise. It records every Authorization header.
 */
type FakeSource = {
	readonly publicUrl: string;
	readonly privateUrl: string;
	readonly bearers: string[];
	stop(): void;
};

function offerOf(publisher: string, plugins: readonly unknown[]): string {
	return JSON.stringify({ format: 1, publisher, plugins, signature: null });
}

/** One plugin that is listed but never installed, so its artifact URL is never fetched. */
function galleryOf(publisher: string) {
	return {
		id: `${publisher}/gallery`,
		version: "1.0.0",
		description: "Pictures in a grid",
		artifact: {
			url: "https://example.org/never-fetched.tar.gz",
			sha256: "0".repeat(64),
		},
	};
}

function startFakeSource(
	publicPublisher: string,
	privatePublisher: string,
	tokens: readonly string[],
): FakeSource {
	const bearers: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const path = new URL(request.url).pathname;
			const authorization = request.headers.get("authorization");
			if (authorization !== null) bearers.push(authorization);
			const json = { headers: { "content-type": "application/json" } };
			if (path === "/public/workbench-source.json")
				return new Response(
					offerOf(publicPublisher, [galleryOf(publicPublisher)]),
					json,
				);
			if (path === "/private/workbench-source.json") {
				const allowed = tokens.some(
					(token) => authorization === `Bearer ${token}`,
				);
				return allowed
					? new Response(offerOf(privatePublisher, []), json)
					: new Response("unauthorized", { status: 401 });
			}
			return new Response("not found", { status: 404 });
		},
	});
	const base = `http://127.0.0.1:${server.port}`;
	return {
		publicUrl: `${base}/public/workbench-source.json`,
		privateUrl: `${base}/private/workbench-source.json`,
		bearers,
		stop: () => server.stop(true),
	};
}

function randomToken(label: string): string {
	return `${label}-${crypto.randomUUID().replaceAll("-", "")}`;
}

type StoredSource = { readonly tokenSecret: string | null };

async function storedSource(
	query: Harness["query"],
	publisher: string,
): Promise<StoredSource | null> {
	const [row] = await query(
		`SELECT token_secret FROM core.plugin_sources WHERE publisher = '${publisher}'`,
	);
	if (row === undefined) return null;
	const secret = row.token_secret;
	return { tokenSecret: typeof secret === "string" ? secret : null };
}

/** `updated_at` of the instance secret holding the source token, in ms, or null without one. */
async function secretUpdatedAt(
	query: Harness["query"],
	publisher: string,
): Promise<number | null> {
	const [row] = await query(
		`SELECT updated_at FROM core.secrets WHERE scope = 'instance' AND name = 'core.source.${publisher}'`,
	);
	return row === undefined ? null : new Date(String(row.updated_at)).getTime();
}

async function auditOperations(
	query: Harness["query"],
	publisher: string,
): Promise<string[]> {
	const rows = await query(
		`SELECT operation FROM core.audit_entries
		WHERE subject_source_publisher = '${publisher}' AND result = 'succeeded' ORDER BY occurred_at, id`,
	);
	return rows.map((row) => String(row.operation));
}

function expectEqual(label: string, actual: unknown, expected: unknown): void {
	if (JSON.stringify(actual) !== JSON.stringify(expected))
		throw new Error(
			`${label}: ${JSON.stringify(actual)} (expected ${JSON.stringify(expected)})`,
		);
}

async function expectFocused(locator: Locator, label: string): Promise<void> {
	if (
		!(await locator.evaluate((element) => element === document.activeElement))
	)
		throw new Error(`${label} does not have the focus`);
}

/** Every place a token could leak to on the page: markup, input values, both web storages. */
async function pageText(page: Page): Promise<string> {
	const values = await page.evaluate(() =>
		JSON.stringify({
			inputs: [...document.querySelectorAll("input")].map(
				(input) => input.value,
			),
			local: { ...window.localStorage },
			session: { ...window.sessionStorage },
		}),
	);
	return `${await page.content()}\n${values}`;
}

const journey: Journey = {
	title:
		"Add a public and a private plugin source (token refused at the field, wrong token, right token), change and set tokens in the dialog, cancel it, remove both sources",
	session: "admin",
	async run({ page, viewport, state, capture, proves, observe, query }) {
		// Own publishers per attempt: a failed attempt leaves its sources behind, and a publisher is unique.
		const attempt = crypto.randomUUID().slice(0, 6);
		const publicPublisher = `acme-${viewport}-${attempt}`;
		const privatePublisher = `globex-${viewport}-${attempt}`;
		const firstToken = randomToken("first");
		const secondToken = randomToken("second");
		const wrongToken = randomToken("wrong");
		const source = startFakeSource(publicPublisher, privatePublisher, [
			firstToken,
			secondToken,
		]);
		try {
			const sources = page.getByRole("region", { name: "Quellen" });
			const url = sources.getByLabel("URL einer workbench-source.json");
			const token = sources.getByLabel("Token (optional)");
			const add = sources.getByRole("button", { name: "Quelle hinzufügen" });
			const status = sources.getByRole("status").first();
			const alert = sources.getByRole("alert").first();
			const item = (publisher: string) =>
				sources
					.getByRole("listitem")
					.filter({ has: page.getByRole("heading", { name: publisher }) });

			await page.goto(state.URL);
			await page.getByRole("link", { name: "Plugins verwalten" }).click();
			await proves(
				"the link Plugins verwalten opens the sources section without sources",
				async () => {
					await sources
						.getByText("Noch keine Quelle hinzugefügt", { exact: false })
						.waitFor({ timeout: 1_000 });
					await url.waitFor({ timeout: 1_000 });
					await token.waitFor({ timeout: 1_000 });
				},
			);
			const overflow = await page.evaluate(
				() => document.documentElement.scrollWidth - window.innerWidth,
			);
			await proves(
				"the plugin administration does not widen the page",
				async () =>
					expectEqual("horizontal overflow in px", overflow <= 0, true),
			);
			await capture("sources-empty");

			await url.fill(source.publicUrl);
			await add.click();
			await proves(
				"a public source is added without a token: status notice, Öffentlich in the list, row without token_secret, offered plugin listed",
				async () => {
					await status
						.getByText(`Die Quelle ${publicPublisher} ist hinzugefügt`, {
							exact: false,
						})
						.waitFor({ timeout: 1_000 });
					await item(publicPublisher)
						.getByText("Öffentlich · ohne Token")
						.waitFor({ timeout: 1_000 });
					await item(publicPublisher)
						.getByText(source.publicUrl, { exact: true })
						.waitFor({ timeout: 1_000 });
					await page
						.getByRole("table", { name: "Verfügbare Plugins" })
						.getByRole("row", { name: `${publicPublisher} gallery 1.0.0` })
						.waitFor({ timeout: 1_000 });
					expectEqual(
						"stored source",
						await storedSource(query, publicPublisher),
						{ tokenSecret: null },
					);
					expectEqual("URL field after adding", await url.inputValue(), "");
				},
			);
			await capture("public-source-added");

			await url.fill(source.privateUrl);
			await add.click();
			await proves(
				"a private source added without a token fails with the hint to enter the token and stores nothing",
				async () => {
					await alert
						.getByText("Ist die Quelle privat, gib zusätzlich ihr Token an", {
							exact: false,
						})
						.waitFor({ timeout: 1_000 });
					expectEqual(
						"stored source",
						await storedSource(query, privatePublisher),
						null,
					);
				},
			);
			await capture("private-source-without-token");

			const requestsBeforeInvalid = source.bearers.length;
			await url.fill(source.privateUrl);
			await token.fill("token mit Leerzeichen ä");
			await add.click();
			await proves(
				"a token with spaces and umlauts is refused at the field: error text, aria-invalid, focus, field emptied, nothing sent",
				async () => {
					await sources
						.getByText("Das Token darf nur sichtbare ASCII-Zeichen enthalten", {
							exact: false,
						})
						.waitFor({ timeout: 1_000 });
					expectEqual(
						"aria-invalid",
						await token.getAttribute("aria-invalid"),
						"true",
					);
					await expectFocused(token, "the token field");
					expectEqual("token field", await token.inputValue(), "");
					expectEqual(
						"requests with a token since",
						source.bearers.length,
						requestsBeforeInvalid,
					);
				},
			);
			await capture("token-invalid");

			await url.fill(source.privateUrl);
			await token.fill(wrongToken);
			await add.click();
			await proves(
				"a wrong token fails with the with-token text, empties the token field and stores neither source nor secret",
				async () => {
					await alert
						.getByText("Die Quelle hat mit diesem Token keine", {
							exact: false,
						})
						.waitFor({ timeout: 1_000 });
					expectEqual("token field", await token.inputValue(), "");
					expectEqual(
						"stored source",
						await storedSource(query, privatePublisher),
						null,
					);
					expectEqual(
						"secret",
						await secretUpdatedAt(query, privatePublisher),
						null,
					);
					expectEqual(
						"the source got the wrong token",
						source.bearers.includes(`Bearer ${wrongToken}`),
						true,
					);
				},
			);
			await capture("private-source-wrong-token");

			await url.fill(source.privateUrl);
			await token.fill(firstToken);
			await add.click();
			await proves(
				"the right token adds the private source: status notice, Privat in the list, both fields empty, token_secret and an instance secret stored",
				async () => {
					await status
						.getByText(
							`Die private Quelle ${privatePublisher} ist hinzugefügt`,
							{ exact: false },
						)
						.waitFor({ timeout: 1_000 });
					await item(privatePublisher)
						.getByText("Privat · Token hinterlegt")
						.waitFor({ timeout: 1_000 });
					expectEqual("URL field", await url.inputValue(), "");
					expectEqual("token field", await token.inputValue(), "");
					expectEqual(
						"stored source",
						await storedSource(query, privatePublisher),
						{ tokenSecret: `core.source.${privatePublisher}` },
					);
					if ((await secretUpdatedAt(query, privatePublisher)) === null)
						throw new Error("no instance secret for the token");
				},
			);
			await capture("private-source-added");

			const change = sources.getByRole("button", {
				name: `Token ändern (Quelle ${privatePublisher})`,
			});
			const changeDialog = page.getByRole("dialog", {
				name: `Token der Quelle ${privatePublisher} ändern`,
			});
			const newToken = changeDialog.getByLabel("Neues Token");
			const confirm = changeDialog.getByRole("button", {
				name: "Token prüfen und speichern",
			});
			await change.click();
			await proves(
				"Token ändern opens the dialog with its title, description and the focus in the empty token field",
				async () => {
					await newToken.waitFor({ timeout: 1_000 });
					await expectFocused(newToken, "the field Neues Token");
					const describedBy =
						await changeDialog.getAttribute("aria-describedby");
					if (describedBy === null) throw new Error("no aria-describedby");
					await changeDialog
						.getByText("Bis dahin gilt das bisherige Token.", { exact: false })
						.waitFor({ timeout: 1_000 });
					expectEqual("token field", await newToken.inputValue(), "");
				},
			);
			await capture("token-dialog-change");

			const secretBeforeWrong = await secretUpdatedAt(query, privatePublisher);
			await newToken.fill(wrongToken);
			await confirm.click();
			await proves(
				"a refused new token keeps the dialog open with an alert, empties and focuses the field, keeps the old secret",
				async () => {
					await changeDialog
						.getByRole("alert")
						.getByText("Das bisherige Token bleibt gespeichert", {
							exact: false,
						})
						.waitFor({ timeout: 1_000 });
					expectEqual("token field", await newToken.inputValue(), "");
					await expectFocused(newToken, "the field Neues Token");
					expectEqual(
						"secret updated_at",
						await secretUpdatedAt(query, privatePublisher),
						secretBeforeWrong,
					);
				},
			);
			await capture("token-dialog-refused");

			await newToken.fill(secondToken);
			await confirm.click();
			await proves(
				"the right new token closes the dialog, returns the focus to Token ändern, shows the status notice and replaces the secret",
				async () => {
					await status
						.getByText(
							`Das Token der Quelle ${privatePublisher} ist geändert`,
							{ exact: false },
						)
						.waitFor({ timeout: 1_000 });
					if (await changeDialog.isVisible())
						throw new Error("the dialog is still open");
					await expectFocused(change, "the button Token ändern");
					const after = await secretUpdatedAt(query, privatePublisher);
					if (
						after === null ||
						secretBeforeWrong === null ||
						after <= secretBeforeWrong
					)
						throw new Error(
							`secret updated_at ${secretBeforeWrong} -> ${after}`,
						);
					expectEqual(
						"the source got the second token",
						source.bearers.includes(`Bearer ${secondToken}`),
						true,
					);
				},
			);
			await capture("token-changed");

			const secretBeforeCancel = await secretUpdatedAt(query, privatePublisher);
			await change.click();
			await newToken.fill(wrongToken);
			await changeDialog.getByRole("button", { name: "Abbrechen" }).click();
			await proves("Abbrechen closes the dialog without a change", async () => {
				if (await changeDialog.isVisible())
					throw new Error("the dialog is still open");
				expectEqual(
					"secret updated_at",
					await secretUpdatedAt(query, privatePublisher),
					secretBeforeCancel,
				);
			});

			const set = sources.getByRole("button", {
				name: `Token hinterlegen (Quelle ${publicPublisher})`,
			});
			const setDialog = page.getByRole("dialog", {
				name: `Token für die Quelle ${publicPublisher} hinterlegen`,
			});
			await set.click();
			await proves(
				"Token hinterlegen on a public source opens the dialog with the set title",
				async () => {
					await setDialog.getByLabel("Neues Token").waitFor({ timeout: 1_000 });
				},
			);
			await capture("token-dialog-set");
			await page.keyboard.press("Escape");
			await proves(
				"Esc closes the dialog and the source stays public",
				async () => {
					if (await setDialog.isVisible())
						throw new Error("the dialog is still open");
					await item(publicPublisher)
						.getByText("Öffentlich · ohne Token")
						.waitFor({ timeout: 1_000 });
					expectEqual(
						"stored source",
						await storedSource(query, publicPublisher),
						{ tokenSecret: null },
					);
				},
			);

			await set.click();
			await setDialog.getByLabel("Neues Token").fill(firstToken);
			await setDialog
				.getByRole("button", { name: "Token prüfen und speichern" })
				.click();
			await proves(
				"setting a token on a public source makes it private",
				async () => {
					await item(publicPublisher)
						.getByText("Privat · Token hinterlegt")
						.waitFor({ timeout: 1_000 });
					expectEqual(
						"stored source",
						await storedSource(query, publicPublisher),
						{ tokenSecret: `core.source.${publicPublisher}` },
					);
				},
			);
			await capture("public-source-made-private");

			await proves(
				"no token is in the markup, an input value, localStorage or sessionStorage",
				async () => {
					const text = await pageText(page);
					for (const value of [firstToken, secondToken, wrongToken])
						if (text.includes(value)) throw new Error("a token is on the page");
				},
			);

			for (const publisher of [publicPublisher, privatePublisher])
				await sources
					.getByRole("button", { name: `Quelle ${publisher} entfernen` })
					.click()
					.then(() =>
						item(publisher).waitFor({ state: "detached", timeout: 10_000 }),
					);
			await proves(
				"removing both sources empties the list and deletes rows and token secrets",
				async () => {
					await sources
						.getByText("Noch keine Quelle hinzugefügt", { exact: false })
						.waitFor({ timeout: 1_000 });
					for (const publisher of [publicPublisher, privatePublisher]) {
						expectEqual(
							`stored source ${publisher}`,
							await storedSource(query, publisher),
							null,
						);
						expectEqual(
							`secret ${publisher}`,
							await secretUpdatedAt(query, publisher),
							null,
						);
					}
				},
			);
			await capture("sources-removed");

			await proves(
				"the audit log names add, token change and removal of the private source",
				async () => {
					expectEqual(
						"audited operations",
						await auditOperations(query, privatePublisher),
						[
							"core.addPrivateSource",
							"core.changeSourceToken",
							"core.removeSource",
						],
					);
				},
			);
			await proves("the server log never contains a token", async () => {
				const log = readFileSync(state.SERVER_LOG, "utf8");
				for (const value of [firstToken, secondToken, wrongToken])
					if (log.includes(value))
						throw new Error("a token is in the server log");
			});
			observe(
				`fake source got ${source.bearers.length} requests with an Authorization header`,
			);
		} finally {
			source.stop();
		}
	},
};

export default journey;
