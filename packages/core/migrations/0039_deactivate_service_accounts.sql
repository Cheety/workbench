ALTER TABLE service_accounts
	ADD COLUMN deactivated_at timestamptz
	CONSTRAINT service_accounts_deactivated_after_creation_check
		CHECK (deactivated_at >= created_at);
