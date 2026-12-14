CREATE TABLE reports (
	id uuid PRIMARY KEY,
	workspace_id uuid NOT NULL,
	job_id text NOT NULL UNIQUE,
	built_by_pid integer NOT NULL,
	built_at timestamptz NOT NULL
);
