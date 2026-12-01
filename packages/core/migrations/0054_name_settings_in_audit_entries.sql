ALTER TABLE audit_entries
	ADD COLUMN setting text CHECK (setting ~ '^[a-z][a-z0-9-]*\.[a-z][a-zA-Z0-9]*$'),
	ADD CONSTRAINT audit_entries_setting_only_succeeded_check
		CHECK (setting IS NULL OR result = 'succeeded');
