CREATE TABLE tasks (
	id uuid PRIMARY KEY,
	workspace_id uuid NOT NULL,
	title text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
	created_at timestamptz NOT NULL
);
