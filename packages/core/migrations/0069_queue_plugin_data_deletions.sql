CREATE TABLE plugin_data_deletions (
	plugin text PRIMARY KEY CHECK (length(plugin) <= 55 AND plugin ~ '^[a-z0-9]+(-[a-z0-9]+)*/[a-z0-9]+(-[a-z0-9]+)*$'),
	requested_at timestamptz NOT NULL
);

ALTER TABLE audit_entries
	ADD COLUMN subject_plugin_data text CHECK (subject_plugin_data IN ('kept', 'deleted')),
	ADD CONSTRAINT audit_entries_subject_plugin_data_of_plugin_check
		CHECK (subject_plugin_data IS NULL OR subject_plugin IS NOT NULL);
