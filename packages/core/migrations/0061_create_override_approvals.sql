CREATE TABLE override_approvals (
	kind text NOT NULL CHECK (kind IN ('view', 'command')),
	target text NOT NULL CHECK (length(target) <= 120 AND target ~ '^[a-z0-9]+(-[a-z0-9]+)*/[a-z0-9]+(-[a-z0-9]+)*\.[a-z][a-zA-Z0-9]*$'),
	plugin text NOT NULL CHECK (length(plugin) <= 55 AND plugin ~ '^[a-z0-9]+(-[a-z0-9]+)*/[a-z0-9]+(-[a-z0-9]+)*$'),
	approved_at timestamptz NOT NULL,
	PRIMARY KEY (kind, target),
	CONSTRAINT override_approvals_of_another_plugin_check CHECK (split_part(target, '.', 1) <> plugin)
);

ALTER TABLE audit_entries
	ADD COLUMN override_plugin text CHECK (length(override_plugin) <= 55 AND override_plugin ~ '^[a-z0-9]+(-[a-z0-9]+)*/[a-z0-9]+(-[a-z0-9]+)*$'),
	ADD COLUMN override_kind text CHECK (override_kind IN ('view', 'command')),
	ADD COLUMN override_target text CHECK (length(override_target) <= 120 AND override_target ~ '^[a-z0-9]+(-[a-z0-9]+)*/[a-z0-9]+(-[a-z0-9]+)*\.[a-z][a-zA-Z0-9]*$'),
	ADD CONSTRAINT audit_entries_override_whole_check
		CHECK ((override_plugin IS NULL) = (override_kind IS NULL) AND (override_kind IS NULL) = (override_target IS NULL)),
	ADD CONSTRAINT audit_entries_override_only_succeeded_check
		CHECK (override_plugin IS NULL OR result = 'succeeded');
