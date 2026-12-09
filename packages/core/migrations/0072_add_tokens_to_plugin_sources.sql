ALTER TABLE plugin_sources
	ADD COLUMN token_secret text UNIQUE CHECK (token_secret ~ '^core\.source\.[a-z0-9]+(-[a-z0-9]+)*$');
