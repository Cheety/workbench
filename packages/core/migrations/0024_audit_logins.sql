ALTER TABLE audit_entries
	ALTER COLUMN actor_kind DROP NOT NULL,
	ALTER COLUMN actor_id DROP NOT NULL,
	ALTER COLUMN operation DROP NOT NULL,
	ADD COLUMN login_failure text;

ALTER TABLE audit_entries DROP CONSTRAINT audit_entries_result_check;

ALTER TABLE audit_entries
	ADD CONSTRAINT audit_entries_result_check CHECK (
		result IN ('succeeded', 'denied', 'logged_in', 'login_failed')
	) NOT VALID;

ALTER TABLE audit_entries
	ADD CONSTRAINT audit_entries_login_failure_check CHECK (
		login_failure IN ('unknown_user', 'wrong_password', 'throttled')
	) NOT VALID;

ALTER TABLE audit_entries
	ADD CONSTRAINT audit_entries_login_failure_of_failed_login_check CHECK (
		(result = 'login_failed') = (login_failure IS NOT NULL)
	) NOT VALID;

ALTER TABLE audit_entries
	ADD CONSTRAINT audit_entries_actor_check CHECK (
		(actor_kind IS NULL) = (actor_id IS NULL)
		AND (actor_kind IS NOT NULL OR result = 'login_failed')
	) NOT VALID;

ALTER TABLE audit_entries
	ADD CONSTRAINT audit_entries_login_check CHECK (
		(result IN ('logged_in', 'login_failed')) = (operation IS NULL)
		AND (
			result NOT IN ('logged_in', 'login_failed')
			OR (
				(actor_kind IS NULL OR actor_kind = 'user')
				AND api_token_id IS NULL
				AND workspace_id IS NULL
			)
		)
	) NOT VALID;

CREATE TABLE login_failure_audits (
	user_id uuid REFERENCES users (id) ON DELETE CASCADE,
	login_failure text NOT NULL CHECK (login_failure IN ('unknown_user', 'wrong_password', 'throttled')),
	minute_started_at timestamptz NOT NULL CHECK (minute_started_at = date_trunc('minute', minute_started_at, 'UTC')),
	UNIQUE NULLS NOT DISTINCT (user_id, login_failure, minute_started_at)
);

CREATE INDEX login_failure_audits_minute_started_at_idx ON login_failure_audits (minute_started_at);
