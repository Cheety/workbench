ALTER TABLE users ALTER COLUMN password_hash DROP NOT NULL;

ALTER TABLE audit_entries DROP CONSTRAINT audit_entries_result_check;

ALTER TABLE audit_entries
	ADD CONSTRAINT audit_entries_result_check CHECK (
		result IN ('succeeded', 'denied', 'logged_in', 'login_failed', 'user_created')
	) NOT VALID;

ALTER TABLE audit_entries DROP CONSTRAINT audit_entries_login_check;

ALTER TABLE audit_entries
	ADD CONSTRAINT audit_entries_login_check CHECK (
		(result IN ('logged_in', 'login_failed', 'user_created')) = (operation IS NULL)
		AND (
			result NOT IN ('logged_in', 'login_failed', 'user_created')
			OR (
				(actor_kind IS NULL OR actor_kind = 'user')
				AND api_token_id IS NULL
				AND workspace_id IS NULL
			)
		)
	) NOT VALID;

ALTER TABLE audit_entries DROP CONSTRAINT audit_entries_login_failure_check;

ALTER TABLE audit_entries
	ADD CONSTRAINT audit_entries_login_failure_check CHECK (
		login_failure IN ('unknown_user', 'wrong_password', 'throttled', 'invalid_oidc_response', 'user_name_taken', 'no_user_name')
	) NOT VALID;

ALTER TABLE login_failure_audits DROP CONSTRAINT login_failure_audits_login_failure_check;

ALTER TABLE login_failure_audits
	ADD CONSTRAINT login_failure_audits_login_failure_check CHECK (
		login_failure IN ('unknown_user', 'wrong_password', 'throttled', 'invalid_oidc_response', 'user_name_taken', 'no_user_name')
	) NOT VALID;
