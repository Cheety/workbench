CREATE TABLE collab_documents (
	document_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
	plugin text NOT NULL,
	type text NOT NULL,
	id text NOT NULL,
	workspace_id uuid NOT NULL,
	stored_bytes integer NOT NULL DEFAULT 0 CHECK (stored_bytes >= 0),
	stored_updates integer NOT NULL DEFAULT 0 CHECK (stored_updates >= 0),
	read_right text NOT NULL CHECK (read_right <> ''),
	edit_right text NOT NULL CHECK (edit_right <> ''),
	bound_at timestamptz NOT NULL,
	UNIQUE (plugin, type, id),
	FOREIGN KEY (plugin, type, id, workspace_id)
		REFERENCES objects (plugin, type, id, workspace_id) ON DELETE CASCADE
);

CREATE INDEX collab_documents_workspace_id_idx
	ON collab_documents (workspace_id);

CREATE TABLE collab_updates (
	sequence bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
	document_id bigint NOT NULL
		REFERENCES collab_documents (document_id) ON DELETE CASCADE,
	content bytea NOT NULL CHECK (octet_length(content) >= 1),
	stored_at timestamptz NOT NULL
);

CREATE INDEX collab_updates_document_idx
	ON collab_updates (document_id, sequence);
