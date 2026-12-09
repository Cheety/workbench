ALTER TABLE plugins
	ADD COLUMN replaced_version text CHECK (replaced_version <> ''),
	ADD COLUMN replaced_digest text CHECK (replaced_digest ~ '^[0-9a-f]{64}$'),
	ADD COLUMN replaced_artifact bytea CHECK (octet_length(replaced_artifact) >= 1),
	ADD CONSTRAINT plugins_replaced_whole_check CHECK (
		(replaced_version IS NULL) = (replaced_digest IS NULL)
		AND (replaced_version IS NULL) = (replaced_artifact IS NULL)
	);

CREATE TABLE plugin_snapshots (
	id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
	plugin text NOT NULL CHECK (length(plugin) <= 55 AND plugin ~ '^[a-z0-9]+(-[a-z0-9]+)*/[a-z0-9]+(-[a-z0-9]+)*$'),
	version text NOT NULL CHECK (version <> ''),
	digest text NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
	artifact bytea NOT NULL CHECK (octet_length(artifact) >= 1),
	replaced_by_version text NOT NULL CHECK (replaced_by_version <> ''),
	taken_at timestamptz NOT NULL
);

CREATE INDEX plugin_snapshots_plugin_idx ON plugin_snapshots (plugin, id);

CREATE TABLE plugin_snapshot_rows (
	snapshot_id bigint NOT NULL REFERENCES plugin_snapshots (id) ON DELETE CASCADE,
	relation text NOT NULL CHECK (relation <> ''),
	content jsonb NOT NULL CHECK (jsonb_typeof(content) = 'object')
);

CREATE INDEX plugin_snapshot_rows_snapshot_id_idx ON plugin_snapshot_rows (snapshot_id, relation);
