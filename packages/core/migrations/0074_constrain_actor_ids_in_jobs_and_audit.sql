ALTER TABLE jobs DROP CONSTRAINT jobs_triggering_actor_check;
ALTER TABLE jobs
	ADD CONSTRAINT jobs_triggering_actor_check CHECK (
		(actor_kind IS NULL AND actor_id IS NULL AND operation IS NULL)
		OR (
			actor_kind IS NOT NULL
			AND actor_kind IN ('user', 'service_account')
			AND actor_id IS NOT NULL
			AND actor_id ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
			AND operation IS NOT NULL
			AND operation <> ''
			AND due_at IS NULL
		)
	) NOT VALID;
ALTER TABLE jobs VALIDATE CONSTRAINT jobs_triggering_actor_check;

ALTER TABLE audit_entries DROP CONSTRAINT audit_entries_actor_id_check;
ALTER TABLE audit_entries
	ADD CONSTRAINT audit_entries_actor_id_check CHECK (
		actor_id = 'core'
		OR actor_id ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
	) NOT VALID;
ALTER TABLE audit_entries VALIDATE CONSTRAINT audit_entries_actor_id_check;

ALTER TABLE audit_entries DROP CONSTRAINT audit_entries_member_check;
ALTER TABLE audit_entries
	ADD CONSTRAINT audit_entries_member_check CHECK (
		(member_kind IS NULL AND member_id IS NULL)
		OR (
			member_kind IS NOT NULL
			AND member_kind IN ('user', 'service_account')
			AND member_id IS NOT NULL
			AND member_id ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
		)
	) NOT VALID;
ALTER TABLE audit_entries VALIDATE CONSTRAINT audit_entries_member_check;
