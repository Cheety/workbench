CREATE INDEX IF NOT EXISTS audit_entries_user_actor_id_idx
	ON audit_entries (actor_id)
	WHERE actor_kind = 'user';

CREATE INDEX IF NOT EXISTS audit_entries_user_member_id_idx
	ON audit_entries (member_id)
	WHERE member_kind = 'user';
