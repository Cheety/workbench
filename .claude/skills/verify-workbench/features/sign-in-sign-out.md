# Sign-in and sign-out

A user opens the Workbench, signs in with name and password, works in the shell and signs out. A refused login says so without revealing whether the name exists; every outcome is audited.

## Sub-features

- `login-form` anonymous visitors see "Bei der Workbench anmelden" with the fields Name and Passwort.
- `login-refused` unknown name or wrong password shows "Name oder Passwort ist falsch." and writes a `login_failed` audit entry.
- `login-ok` valid credentials open the shell ("Angemeldet als admin") and write `logged_in`.
- `session-cookie` the cookie `__Host-workbench-session` is Secure, HttpOnly, SameSite=Strict, path `/`.
- `session-reload` a reload stays signed in.
- `logout` "Abmelden" returns to the form and ends this session on the server; other sessions of the user stay valid.
- `login-oidc` sign-in through an OpenID Connect provider (NEEDS USER, see Gotchas).

## How to get to it (user POV)

- Open `http://localhost:<port>/` without a session: the form is the page.
- "Abmelden" in the banner of the shell.

## Driving it with drive.ts

Preconditions: baseline run, doctor all `ok`.

- **Whole flow, all viewports.** `bun $S/drive.ts <run-id> sign-in-sign-out`. Nine proofs per viewport: form visible; "ghost-<viewport>-<ts>" with a wrong password shows "Name oder Passwort ist falsch."; an `unknown_user` audit entry exists from the last two minutes; `admin` with the run password shows `navigation "Navigation"` and "Angemeldet als admin"; one more `logged_in` row in `core.audit_entries`; the cookie flags above; the reload stays signed in; "Abmelden" shows the form again; `GET /api/session` with the old cookie answers 401.
- **Evidence.** `<journey>/<viewport>/01-sign-in-form`, `02-credentials-refused`, `03-signed-in-shell`, `04-after-reload`, `05-signed-out`, `journey.webm`, `result.json`.
- **Second view.** `SELECT result, login_failure, count(*) FROM core.audit_entries GROUP BY 1, 2` through psql (`docker compose -f compose.dev.yaml exec -T postgres psql -U workbench -d workbench_verify_<run-id>`).

## Gotchas

- The login failures of one minute are folded into one audit entry per (user, kind, minute). Assert "an entry exists in the last two minutes", not "one more row".
- Failed logins are throttled per name after about five attempts (429, "Zu viele Versuche. Versuche es später erneut."). The journey uses a new unknown name each run so the admin is never throttled; do not loop wrong passwords against `admin`.
- A sign-out ends only the session whose cookie it is sent with (`DELETE FROM core.sessions WHERE token_hash = …`), not the other sessions of the user. The journey signs out the session it signed in itself, so a ui-kit `auth.json` saved before `sign-in-sign-out` stays valid afterwards. `drive.ts` signs in fresh for every journey.
- On 390 px the document is wider than the viewport (481 px), so "Abmelden" lies partly outside it and a pointer click fails. The journey records this with `observe` and signs out with focus + Enter. This is a layout finding, not a harness bug.
- Use `localhost`, not `127.0.0.1`, or the `__Host-` cookie is rejected.
- NEEDS USER, `login-oidc`: the OIDC sign-in needs an OpenID Connect provider configured for this instance (issuer, client id and secret, redirect URI `http://localhost:<port>/...`). None is available locally; the `desk-verify-oidc` container on this machine belongs to another project and is not configured for the Workbench. Not driven, not verified.
- NEEDS USER: invitation redemption (a user created by invitation) has no UI path in the shell; only the API. Not driven.
