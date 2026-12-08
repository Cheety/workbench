CREATE TABLE plugins (
	publisher text NOT NULL CHECK (publisher ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
	name text NOT NULL CHECK (name ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
	version text NOT NULL CHECK (version <> ''),
	digest text NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
	source text NOT NULL CHECK (source IN ('built_in')),
	active boolean NOT NULL,
	artifact bytea NOT NULL CHECK (octet_length(artifact) >= 1),
	installed_at timestamptz NOT NULL,
	PRIMARY KEY (publisher, name),
	CHECK (length(publisher) + length(name) <= 54)
);
