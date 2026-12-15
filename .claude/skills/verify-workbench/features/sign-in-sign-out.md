# Sign-in and sign-out

A user opens the Workbench, signs in with name and password, works in the shell and signs out. A refused login says so without revealing whether the name exists; every login and every refusal of the credentials is audited.

## Sub-features

- `login-form` anonymous visitors see "Bei der Workbench anmelden" with the fields Name and Passwort.
- `login-refused` unknown name, wrong password or a deactivated user shows "Name oder Passwort ist falsch." and writes a `login_failed` audit entry (`unknown_user`, `wrong_password`, `deactivated_user`).
- `login-ok` valid credentials open the shell ("Angemeldet als admin") and write `logged_in`.
- `operator-user` a user the operator makes with `bun run create-user` is stored as Argon2id at production cost (`$argon2id$v=19$m=65536,t=2,p=1$`) and can sign in.
- `refusals-alike` an unknown name and a wrong password get the same status, the same message and about the same response time (the unknown name is checked against a hash of no user at production cost); the wrong password is audited as `wrong_password` of that user.
- `session-cookie` the cookie `__Host-workbench-session` is Secure, HttpOnly, SameSite=Strict, path `/`.
- `session-reload` a reload stays signed in.
- `logout` "Abmelden" returns to the form and ends this session on the server; other sessions of the user stay valid.
- `invitation-redemption` `POST /api/session/invitation` with the token of an invitation made by `core.createInvitation`, a name and a password creates the user, redeems the invitation and opens a session (API only, no UI).
- `body-not-utf8` a request body that is not UTF-8 is unreadable input: the login, the invitation redemption and a plugin operation answer 400 `invalid_input` (detail "the request body is not UTF-8 JSON") and run nothing; a body over 1 MiB gets 413 `body_too_large` first; UTF-8 with multi-byte characters round-trips unchanged.
- `login-oidc` sign-in through an OpenID Connect provider (NEEDS USER, see Gotchas).

## How to get to it (user POV)

- Open `http://localhost:<port>/` without a session: the form is the page.
- "Abmelden" in the banner of the shell.

## Driving it with drive.ts

Preconditions: baseline run, doctor all `ok`.

- **Whole flow, all viewports.** `bun $S/drive.ts <run-id> sign-in-sign-out`. Eleven proofs per viewport: form visible; "ghost-<viewport>-<ts>" with a wrong password shows "Name oder Passwort ist falsch."; the `unknown_user` audit entries rose by exactly one, so this viewport's refusal added its own entry; `admin` with the run password shows `navigation "Navigation"` and "Angemeldet als admin"; one more `logged_in` row in `core.audit_entries`; the cookie flags above; `GET /api/session` with the cookie, sent outside the browser, answers 200; the reload stays signed in; the document has no horizontal overflow and "Abmelden" lies fully in the viewport (measured before the click, because Playwright scrolls a click target into view); a pointer click on "Abmelden" shows the form again; `GET /api/session` with the old cookie answers 401.
- **Refusals and the operator's user, all viewports.** `bun $S/drive.ts <run-id> login-refusals` (run it from the repo root: it calls `bun run create-user`). Five proofs per viewport: a fresh `operator-<viewport>-<ts>` made by the command has the production hash prefix; three unknown names and three wrong passwords for that user, alternating, all get the same status and "Name oder Passwort ist falsch."; a `wrong_password` entry with that user as actor; the median duration of the unknown-name requests is at least a quarter of the wrong-password median; the user then signs in. The durations are recorded as an observation in `result.json`. Evidence `01-unknown-name-refused`, `02-wrong-password-refused`, `03-signed-in-shell`.
- **Bodies that are not UTF-8 and invitation redemption, all viewports.** `bun $S/drive.ts <run-id> request-body-encoding`. A browser always encodes UTF-8, so the journey plays an HTTP client and sends every body as raw bytes (`{"title":"M` + byte `0xFC` + `ller …"}`); an object in Playwright's `data` would be re-encoded and prove nothing. Ten proofs per viewport: `workbench/reference.createNote` in the admin session (CSRF from `GET /api/session`) answers 400 `invalid_input` with detail "the request body is not UTF-8 JSON"; no note row and no audit row was added; a body over 1 MiB with the same byte answers 413 `body_too_large`; the title `Jürgen 🦊 <viewport>-<ts>` answers 200 and is stored unchanged; the Referenz view lists it by its exact name and no title with U+FFFD (compact at tablet: observation, proven by answer and row); `POST /api/session` without a session answers 400 `invalid_input` without `Set-Cookie`; after it the server log has no `login failed` or `user logged in` and neither `login_failed` audit rows nor `core.login_throttles` rows grew; an invitation (`core.createInvitation`, role `viewer`) refuses the body with 400 `invalid_input`, keeps `redeemed_at` null and `redemption_attempts` 0 and no user is created; the same invitation then redeems with `jürgen-<viewport>-<ts>`: 200, session cookie, the user row has the name unchanged. Evidence `01-referenz-before`, `02-referenz-after-utf8-note`, `03-referenz-after-requests`.
- **Evidence.** `<journey>/<viewport>/01-sign-in-form`, `02-credentials-refused`, `03-signed-in-shell`, `04-after-reload`, `05-signed-out`, `journey.webm`, `result.json`.
- **Second view.** `SELECT result, login_failure, count(*) FROM core.audit_entries GROUP BY 1, 2` through psql (`docker compose -f compose.dev.yaml exec -T postgres psql -U workbench -d workbench_verify_<run-id>`).

## Gotchas

- The login failures of one minute are folded into one audit entry per (user, kind, UTC minute). Before the refused attempt the journey checks whether the current minute already has an `unknown_user` entry (from an earlier viewport); if so it waits for the next minute and records an observation, then requires one more row. Expect about one extra minute per viewport after the first.
- Failed logins are throttled per name after about five attempts (429, "Zu viele Versuche. Versuche es später erneut."). The journey uses a new unknown name each run so the admin is never throttled; do not loop wrong passwords against `admin`.
- A sign-out ends only the session whose cookie it is sent with (`DELETE FROM core.sessions WHERE token_hash = …`), not the other sessions of the user. The journey signs out the session it signed in itself, so a ui-kit `auth.json` saved before `sign-in-sign-out` stays valid afterwards. `drive.ts` signs in fresh for every journey.
- The sign-out is a pointer click with no keyboard fallback. If "Abmelden" leaves the viewport again (as at 390 px before #192, when the document was 481 px wide), the fit proof fails; do not add the fallback back.
- Use `localhost`, not `127.0.0.1`, or the `__Host-` cookie is rejected.
- `login-refusals` makes one new user per viewport and run and gives it three wrong passwords, below the throttle of about five; it never sends a wrong password for `admin`. The time proof only catches a cheap hash of no user (well under 1 ms against about 100 ms); it is no timing-attack measurement.
- NEEDS USER, `login-oidc`: the OIDC sign-in needs an OpenID Connect provider and all four OIDC variables on the server, or none (`packages/core/src/config.ts`; a partial set stops the start): `OIDC_ISSUER` an `https://` URL with a host, without query or fragment, at most 2048 characters; `OIDC_CLIENT_ID` at most 255 characters; `OIDC_CLIENT_SECRET` (or `OIDC_CLIENT_SECRET_FILE`); `OIDC_REDIRECT_URL` an `https://` URL with a host and exactly the path `/api/session/oidc/callback`, without query or fragment. The provider registers the instance as a confidential client with the code flow, `client_secret_basic`, scopes `openid profile email` and exactly that redirect URL (README "Anmelden über den OIDC-Provider"). So the instance must also be reachable over https at the redirect URL's host; `launch.sh` serves plain http on `localhost:<port>`. None of this is available locally; the `desk-verify-oidc` container on this machine belongs to another project and is not configured for the Workbench. Not driven, not verified.
- A login refused because too many password checks already run (`too_many_password_checks`, `packages/core/src/sessions.ts`) is only logged (`login failed`), not audited. It needs parallel load to provoke; not driven.
- Not driven: `deactivated_user` (the shell has no UI to deactivate a user).
- Invitation redemption has no UI path in the shell; the API is its only path, so `request-body-encoding` drives it there. It never logs or captures the invitation token. Each viewport creates one invitation and one user `jürgen-<viewport>-<ts>`.
- `request-body-encoding` must not run in parallel with `sign-in-sign-out` or `login-refusals` on the same run: its redemption writes `logged_in`, which those journeys count.
