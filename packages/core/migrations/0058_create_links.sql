ALTER TABLE objects
	ADD CONSTRAINT objects_key_workspace_key UNIQUE (plugin, type, id, workspace_id);

CREATE TABLE links (
	workspace_id uuid NOT NULL,
	from_plugin text NOT NULL,
	from_type text NOT NULL,
	from_id text NOT NULL,
	link_type text NOT NULL CHECK (length(link_type) <= 106 AND link_type ~ '^[a-z0-9]+(-[a-z0-9]+)*/[a-z0-9]+(-[a-z0-9]+)*\.[a-z][a-z0-9]*(-[a-z0-9]+)*$'),
	to_plugin text NOT NULL,
	to_type text NOT NULL,
	to_id text NOT NULL,
	PRIMARY KEY (from_plugin, from_type, from_id, link_type, to_plugin, to_type, to_id),
	FOREIGN KEY (from_plugin, from_type, from_id, workspace_id)
		REFERENCES objects (plugin, type, id, workspace_id) ON DELETE CASCADE,
	FOREIGN KEY (to_plugin, to_type, to_id, workspace_id)
		REFERENCES objects (plugin, type, id, workspace_id) ON DELETE CASCADE
);

CREATE INDEX links_to_type_idx
	ON links (to_plugin, to_type, to_id, link_type, from_plugin, from_type, from_id);
