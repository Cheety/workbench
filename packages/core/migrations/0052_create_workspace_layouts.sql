CREATE TABLE workspace_layouts (
	id uuid PRIMARY KEY,
	workspace_id uuid NOT NULL REFERENCES workspaces (id),
	name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
	layout_plugin text NOT NULL CHECK (layout_plugin ~ '^[a-z][a-z0-9-]*$'),
	regions jsonb NOT NULL CHECK (jsonb_typeof(regions) = 'object'),
	published_at timestamptz NOT NULL
);

CREATE INDEX workspace_layouts_workspace_published_at_idx
	ON workspace_layouts (workspace_id, published_at DESC, id DESC);
