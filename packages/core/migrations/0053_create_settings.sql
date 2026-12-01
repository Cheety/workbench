CREATE TABLE instance_setting_values (
	setting text PRIMARY KEY CHECK (setting ~ '^[a-z][a-z0-9-]*\.[a-z][a-zA-Z0-9]*$'),
	value jsonb NOT NULL CHECK (octet_length(value::text) <= 65536),
	set_at timestamptz NOT NULL
);

CREATE TABLE workspace_setting_values (
	workspace_id uuid NOT NULL REFERENCES workspaces (id),
	setting text NOT NULL CHECK (setting ~ '^[a-z][a-z0-9-]*\.[a-z][a-zA-Z0-9]*$'),
	value jsonb NOT NULL CHECK (octet_length(value::text) <= 65536),
	set_at timestamptz NOT NULL,
	PRIMARY KEY (workspace_id, setting)
);

CREATE TABLE user_setting_values (
	actor_kind text NOT NULL CHECK (actor_kind IN ('user', 'service_account')),
	actor_id text NOT NULL CHECK (actor_id <> ''),
	setting text NOT NULL CHECK (setting ~ '^[a-z][a-z0-9-]*\.[a-z][a-zA-Z0-9]*$'),
	value jsonb NOT NULL CHECK (octet_length(value::text) <= 65536),
	set_at timestamptz NOT NULL,
	PRIMARY KEY (actor_kind, actor_id, setting)
);

CREATE TABLE setting_locks (
	setting text PRIMARY KEY CHECK (setting ~ '^[a-z][a-z0-9-]*\.[a-z][a-zA-Z0-9]*$'),
	locked_at timestamptz NOT NULL
);
