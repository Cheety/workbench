CREATE TABLE oidc_identities (
	issuer text NOT NULL CHECK (length(issuer) BETWEEN 1 AND 2048),
	subject text NOT NULL CHECK (length(subject) BETWEEN 1 AND 255),
	user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	created_at timestamptz NOT NULL,
	PRIMARY KEY (issuer, subject),
	UNIQUE (user_id, issuer)
);
