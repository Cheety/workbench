ALTER TABLE links
	ADD CONSTRAINT links_not_self_check
		CHECK ((from_plugin, from_type, from_id) <> (to_plugin, to_type, to_id));
