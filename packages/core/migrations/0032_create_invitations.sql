CREATE TABLE invitations (
	id uuid PRIMARY KEY,
	token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
	workspace_id uuid NOT NULL REFERENCES workspaces (id),
	role text NOT NULL REFERENCES roles (name),
	created_at timestamptz NOT NULL,
	expires_at timestamptz NOT NULL CHECK (expires_at > created_at),
	revoked_at timestamptz CHECK (revoked_at >= created_at),
	redeemed_at timestamptz CHECK (redeemed_at >= created_at),
	user_id uuid REFERENCES users (id) ON DELETE SET NULL,
	CONSTRAINT invitations_settled_once_check CHECK (revoked_at IS NULL OR redeemed_at IS NULL),
	CONSTRAINT invitations_user_of_redeemed_check CHECK (user_id IS NULL OR redeemed_at IS NOT NULL)
);
