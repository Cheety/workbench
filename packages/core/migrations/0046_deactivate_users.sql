ALTER TABLE users
	ADD COLUMN deactivated_at timestamptz
	CONSTRAINT users_deactivated_after_creation_check
		CHECK (deactivated_at >= created_at);
