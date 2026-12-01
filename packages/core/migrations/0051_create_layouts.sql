CREATE TABLE layouts (
	workspace_id uuid NOT NULL REFERENCES workspaces (id),
	actor_kind text NOT NULL CHECK (actor_kind IN ('user', 'service_account')),
	actor_id text NOT NULL CHECK (actor_id <> ''),
	layout_plugin text NOT NULL CHECK (layout_plugin ~ '^[a-z][a-z0-9-]*$'),
	regions jsonb NOT NULL CHECK (jsonb_typeof(regions) = 'object'),
	saved_at timestamptz NOT NULL,
	PRIMARY KEY (workspace_id, actor_kind, actor_id)
);

CREATE INDEX layouts_actor_idx ON layouts (actor_kind, actor_id);
