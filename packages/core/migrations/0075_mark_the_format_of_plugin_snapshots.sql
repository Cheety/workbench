ALTER TABLE plugin_snapshots
	ADD COLUMN format smallint NOT NULL DEFAULT 1 CHECK (format BETWEEN 1 AND 2);

ALTER TABLE plugin_snapshots ALTER COLUMN format DROP DEFAULT;
