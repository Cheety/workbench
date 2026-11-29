ALTER TABLE audit_entries
	ADD COLUMN subject_api_token_expires_at timestamptz(3),
	ADD COLUMN subject_api_token_operations jsonb,
	ADD COLUMN subject_api_token_workspaces jsonb;

ALTER TABLE audit_entries
	ADD CONSTRAINT audit_entries_subject_api_token_limits_check CHECK (
		(
			subject_api_token_expires_at IS NULL
			AND subject_api_token_operations IS NULL
			AND subject_api_token_workspaces IS NULL
		)
		OR (
			subject_api_token_expires_at IS NOT NULL
			AND subject_api_token_id IS NOT NULL
			AND (
				subject_api_token_operations IS NULL
				OR (
					jsonb_typeof(subject_api_token_operations) = 'array'
					AND NOT jsonb_path_exists(subject_api_token_operations, '$[*] ? (@.type() != "string")')
				)
			)
			AND (
				subject_api_token_workspaces IS NULL
				OR (
					jsonb_typeof(subject_api_token_workspaces) = 'array'
					AND NOT jsonb_path_exists(subject_api_token_workspaces, '$[*] ? (@.type() != "string")')
				)
			)
		)
	) NOT VALID;

ALTER TABLE audit_entries VALIDATE CONSTRAINT audit_entries_subject_api_token_limits_check;
