CREATE TABLE login_throttles (
	name text PRIMARY KEY CHECK (length(name) BETWEEN 1 AND 200),
	window_started_at timestamptz NOT NULL,
	attempts integer NOT NULL CHECK (attempts >= 1)
);

CREATE INDEX login_throttles_window_started_at_idx ON login_throttles (window_started_at);
