ALTER TABLE audit_entries
	ADD COLUMN subject_plugin text CHECK (length(subject_plugin) <= 55 AND subject_plugin ~ '^[a-z0-9]+(-[a-z0-9]+)*/[a-z0-9]+(-[a-z0-9]+)*$'),
	ADD COLUMN subject_plugin_version text CHECK (subject_plugin_version <> ''),
	ADD COLUMN subject_plugin_digest text CHECK (subject_plugin_digest ~ '^[0-9a-f]{64}$'),
	ADD CONSTRAINT audit_entries_subject_plugin_whole_check
		CHECK ((subject_plugin IS NULL) = (subject_plugin_version IS NULL) AND (subject_plugin_version IS NULL) = (subject_plugin_digest IS NULL)),
	ADD CONSTRAINT audit_entries_subject_plugin_only_succeeded_check
		CHECK (subject_plugin IS NULL OR result = 'succeeded');
