ALTER TABLE jobs
	ADD COLUMN plugin_version text CHECK (plugin_version <> '');

CREATE TABLE started_plugins (
	publisher text NOT NULL CHECK (publisher ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
	name text NOT NULL CHECK (name ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
	version text NOT NULL CHECK (version <> ''),
	digest text NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
	PRIMARY KEY (publisher, name)
);
