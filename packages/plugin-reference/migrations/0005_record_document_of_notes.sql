ALTER TABLE notes ADD COLUMN has_document boolean NOT NULL DEFAULT false;

CREATE INDEX notes_without_document ON notes (workspace_id, id) WHERE NOT has_document;
