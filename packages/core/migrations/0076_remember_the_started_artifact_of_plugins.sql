ALTER TABLE plugins
	ADD COLUMN started_digest text CHECK (started_digest ~ '^[0-9a-f]{64}$');

-- Which artifact last started is not known from before. A pending update keeps
-- the Snapshot it would have got; any other plugin is remembered by the first
-- start that loads it, as its installed version may never have run.
UPDATE plugins SET started_digest = replaced_digest
WHERE replaced_digest IS NOT NULL;
