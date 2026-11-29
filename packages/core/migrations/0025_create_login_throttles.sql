CREATE TABLE login_throttles (
	name_hash text PRIMARY KEY CHECK (name_hash ~ '^[0-9a-f]{64}$'),
	window_started_at timestamptz NOT NULL,
	attempts integer NOT NULL CHECK (attempts >= 1)
);

CREATE INDEX login_throttles_window_started_at_idx ON login_throttles (window_started_at);
