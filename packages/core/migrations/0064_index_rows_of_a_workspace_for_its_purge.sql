CREATE INDEX IF NOT EXISTS links_workspace_id_idx
	ON links (workspace_id);

CREATE INDEX IF NOT EXISTS invitations_workspace_id_idx
	ON invitations (workspace_id);

CREATE INDEX IF NOT EXISTS idempotency_keys_workspace_id_idx
	ON idempotency_keys (workspace_id);

CREATE INDEX IF NOT EXISTS jobs_workspace_id_idx
	ON jobs (workspace_id)
	WHERE workspace_id IS NOT NULL;
