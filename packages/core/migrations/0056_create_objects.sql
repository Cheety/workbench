CREATE TABLE objects (
	plugin text NOT NULL CHECK (plugin ~ '^[a-z][a-z0-9-]*$'),
	type text NOT NULL CHECK (length(type) <= 50 AND type ~ '^[a-z][a-zA-Z0-9]*$'),
	id text NOT NULL CHECK (length(id) BETWEEN 1 AND 200),
	workspace_id uuid NOT NULL REFERENCES workspaces (id),
	title text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
	PRIMARY KEY (plugin, type, id)
);

CREATE INDEX objects_workspace_title_idx
	ON objects (workspace_id, lower(title) text_pattern_ops);
