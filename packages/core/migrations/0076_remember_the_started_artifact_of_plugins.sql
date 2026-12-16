ALTER TABLE plugins
	ADD COLUMN started_digest text CHECK (started_digest ~ '^[0-9a-f]{64}$');

-- Which artifact last started is not known from before; taking the one whose
-- data the plugin holds keeps the Snapshot a pending update would have got.
UPDATE plugins SET started_digest = COALESCE(replaced_digest, digest);
