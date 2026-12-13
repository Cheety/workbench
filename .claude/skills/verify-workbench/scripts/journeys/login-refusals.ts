import { randomBytes } from "node:crypto";
import type { Harness, Journey, Page } from "../drive.ts";

/** The parameters every instance hashes passwords with (ADR-0025): Argon2id, 64 MiB, 2 passes, 1 thread. */
const PRODUCTION_HASH_PREFIX = "$argon2id$v=19$m=65536,t=2,p=1$";
const REFUSAL_MESSAGE = "Name oder Passwort ist falsch.";
/** Refusals per kind; the known user gets this many wrong passwords, below the throttle of about five per name. */
const ATTEMPTS = 3;
/**
 * An unknown name must be checked against a hash of no user at the cost of a real one, so the two refusals
 * cannot be told apart by time. A cheap hash would answer in well under a millisecond against roughly 100 ms;
 * a quarter leaves room for load and noise while still catching that.
 */
const MINIMUM_SHARE_OF_WRONG_PASSWORD_TIME = 0.25;

/** Creates a user the way an operator does: `bun run create-user` from the repo root (drive.ts runs there), password on standard input. */
async function createUserByCommand(
	state: Harness["state"],
	name: string,
	password: string,
): Promise<void> {
	const command = Bun.spawn(
		["bun", "run", "--silent", "create-user", "--name", name],
		{
			stdin: new TextEncoder().encode(password),
			stdout: "pipe",
			stderr: "pipe",
			env: {
				...process.env,
				DATABASE_URL: state.DATABASE_URL,
				// The command only checks that a key is set; it encrypts nothing.
				SECRETS_KEY: randomBytes(32).toString("base64"),
			},
		},
	);
	if ((await command.exited) !== 0)
		throw new Error(
			`create-user exited ${command.exitCode}: ${await new Response(command.stderr).text()}`,
		);
}

type Refusal = { readonly status: number; readonly milliseconds: number };

/** Submits the form and returns the status and duration of the login request. */
async function submitLogin(
	page: Page,
	name: string,
	password: string,
): Promise<Refusal> {
	await page.getByLabel("Name").fill(name);
	await page.getByLabel("Passwort").fill(password);
	const response = page.waitForResponse(
		(candidate) =>
			new URL(candidate.url()).pathname === "/api/session" &&
			candidate.request().method() === "POST",
	);
	const startedAt = performance.now();
	await page.getByRole("button", { name: "Anmelden" }).click();
	const status = (await response).status();
	return { status, milliseconds: performance.now() - startedAt };
}

function median(values: readonly number[]): number {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)] ?? Number.NaN;
}

const journey: Journey = {
	title:
		"A user made by the create-user command: stored at production cost, refused like an unknown name, then signed in",
	session: "none",
	async run({ page, viewport, state, capture, observe, proves, query }) {
		const stamp = Date.now();
		const knownName = `operator-${viewport}-${stamp}`;
		const knownPassword = randomBytes(16).toString("hex");

		await createUserByCommand(state, knownName, knownPassword);
		await proves(
			"the create-user command stores an Argon2id hash at production cost",
			async () => {
				const [row] = await query(
					`SELECT left(password_hash, ${PRODUCTION_HASH_PREFIX.length}) AS prefix FROM core.users WHERE name = '${knownName}'`,
				);
				if (row?.prefix !== PRODUCTION_HASH_PREFIX)
					throw new Error(`hash parameters: ${String(row?.prefix)}`);
			},
		);

		await page.goto(state.URL);
		const unknown: Refusal[] = [];
		const wrong: Refusal[] = [];
		for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
			unknown.push(
				await submitLogin(
					page,
					`ghost-${viewport}-${stamp}-${attempt}`,
					"not-the-password",
				),
			);
			await page.getByText(REFUSAL_MESSAGE).waitFor();
			if (attempt === 1) await capture("unknown-name-refused");
			wrong.push(await submitLogin(page, knownName, "not-the-password"));
			await page.getByText(REFUSAL_MESSAGE).waitFor();
			if (attempt === 1) await capture("wrong-password-refused");
		}

		await proves(
			"an unknown name and a wrong password get the same status and message",
			async () => {
				const statuses = new Set([...unknown, ...wrong].map((r) => r.status));
				if (statuses.size !== 1)
					throw new Error(`statuses: ${[...statuses].join(", ")}`);
				await page.getByText(REFUSAL_MESSAGE).waitFor({ timeout: 1_000 });
			},
		);
		await proves(
			"the wrong password is audited as wrong_password of that user",
			async () => {
				const [row] = await query(
					`SELECT count(*)::int AS n FROM core.audit_entries a JOIN core.users u ON u.id::text = a.actor_id
					 WHERE u.name = '${knownName}' AND a.login_failure = 'wrong_password'`,
				);
				if (Number(row?.n) < 1) throw new Error("no wrong_password entry");
			},
		);
		const unknownMedian = median(unknown.map((r) => r.milliseconds));
		const wrongMedian = median(wrong.map((r) => r.milliseconds));
		observe(
			`login request durations, unknown name: ${unknown.map((r) => r.milliseconds.toFixed(0)).join(", ")} ms (median ${unknownMedian.toFixed(0)}); wrong password: ${wrong.map((r) => r.milliseconds.toFixed(0)).join(", ")} ms (median ${wrongMedian.toFixed(0)})`,
		);
		await proves(
			"refusing an unknown name costs about as much as refusing a wrong password",
			async () => {
				if (unknownMedian < wrongMedian * MINIMUM_SHARE_OF_WRONG_PASSWORD_TIME)
					throw new Error(
						`median ${unknownMedian.toFixed(0)} ms vs ${wrongMedian.toFixed(0)} ms`,
					);
			},
		);

		await submitLogin(page, knownName, knownPassword);
		await proves("the user made by the command signs in", async () => {
			await page
				.getByText(`Angemeldet als ${knownName}`)
				.waitFor({ timeout: 1_000 });
		});
		await capture("signed-in-shell");
	},
};

export default journey;
