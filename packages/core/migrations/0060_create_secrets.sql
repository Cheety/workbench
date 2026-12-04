CREATE TABLE secrets (
	id uuid PRIMARY KEY,
	scope text NOT NULL CHECK (scope IN ('instance', 'workspace', 'user', 'service_account')),
	workspace_id uuid REFERENCES workspaces (id),
	user_id uuid REFERENCES users (id),
	service_account_id uuid REFERENCES service_accounts (id),
	holder text NOT NULL GENERATED ALWAYS AS (coalesce(workspace_id::text, user_id::text, service_account_id::text, '')) STORED,
	name text NOT NULL CHECK (length(name) <= 100 AND name ~ '^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$'),
	nonce bytea NOT NULL CHECK (octet_length(nonce) = 12),
	ciphertext bytea NOT NULL CHECK (octet_length(ciphertext) BETWEEN 17 AND 65552),
	created_at timestamptz NOT NULL,
	updated_at timestamptz NOT NULL,
	CONSTRAINT secrets_holder_of_scope CHECK (
		(workspace_id IS NOT NULL) = (scope = 'workspace')
		AND (user_id IS NOT NULL) = (scope = 'user')
		AND (service_account_id IS NOT NULL) = (scope = 'service_account')
	),
	CONSTRAINT secrets_once_per_holder_key UNIQUE (scope, holder, name)
);

CREATE INDEX secrets_user_id_idx ON secrets (user_id) WHERE user_id IS NOT NULL;
