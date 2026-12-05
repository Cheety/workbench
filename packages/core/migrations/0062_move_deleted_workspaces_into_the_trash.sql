ALTER TABLE workspaces
	ADD COLUMN deleted_at timestamptz
	CONSTRAINT workspaces_deleted_after_creation_check
		CHECK (deleted_at >= created_at);

CREATE INDEX workspaces_deleted_at_idx
	ON workspaces (deleted_at)
	WHERE deleted_at IS NOT NULL;
