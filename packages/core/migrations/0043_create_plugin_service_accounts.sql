ALTER TABLE service_accounts
	ADD COLUMN plugin text
	CONSTRAINT service_accounts_plugin_name_check CHECK (plugin ~ '^[a-z][a-z0-9-]*$');

ALTER TABLE service_accounts
	ADD CONSTRAINT service_accounts_plugin_key UNIQUE (plugin);
