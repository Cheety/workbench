CREATE TABLE plugin_sources (
	id uuid PRIMARY KEY,
	publisher text NOT NULL UNIQUE CHECK (publisher ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND publisher <> 'workbench'),
	url text NOT NULL CHECK (url ~ '^https?://' AND length(url) <= 2048),
	offered jsonb NOT NULL CHECK (jsonb_typeof(offered) = 'array'),
	fetched_at timestamptz NOT NULL,
	added_at timestamptz NOT NULL
);

ALTER TABLE plugins
	DROP CONSTRAINT plugins_source_check,
	ADD CONSTRAINT plugins_source_check CHECK (source IN ('built_in', 'added')),
	ADD COLUMN source_id uuid REFERENCES plugin_sources (id) ON DELETE SET NULL,
	ADD CONSTRAINT plugins_source_id_check CHECK (source = 'added' OR source_id IS NULL);

ALTER TABLE audit_entries
	ADD COLUMN subject_source_publisher text CHECK (subject_source_publisher ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
	ADD COLUMN subject_source_url text CHECK (length(subject_source_url) <= 2048),
	ADD CONSTRAINT audit_entries_subject_source_whole_check
		CHECK ((subject_source_publisher IS NULL) = (subject_source_url IS NULL)),
	ADD CONSTRAINT audit_entries_subject_source_only_succeeded_check
		CHECK (subject_source_publisher IS NULL OR result = 'succeeded');
