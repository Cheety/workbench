ALTER TABLE plugins
	ADD COLUMN snapshot_to_restore bigint REFERENCES plugin_snapshots (id);
