CREATE TABLE shortcuts (
	actor_kind text NOT NULL CHECK (actor_kind IN ('user', 'service_account')),
	actor_id text NOT NULL CHECK (actor_id <> ''),
	command text NOT NULL CHECK (length(command) <= 200 AND command ~ '^[a-z][a-z0-9-]*\.[a-z][a-zA-Z0-9]*$'),
	shortcut text CHECK (length(shortcut) BETWEEN 1 AND 64),
	set_at timestamptz NOT NULL,
	PRIMARY KEY (actor_kind, actor_id, command),
	CONSTRAINT shortcuts_once_per_actor_key UNIQUE (actor_kind, actor_id, shortcut)
);
