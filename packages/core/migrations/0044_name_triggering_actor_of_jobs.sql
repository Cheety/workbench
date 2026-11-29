ALTER TABLE jobs
	ADD COLUMN actor_kind text,
	ADD COLUMN actor_id text,
	ADD COLUMN operation text;

ALTER TABLE jobs
	ADD CONSTRAINT jobs_triggering_actor_check CHECK (
		(actor_kind IS NULL AND actor_id IS NULL AND operation IS NULL)
		OR (
			actor_kind IN ('user', 'service_account')
			AND actor_id <> ''
			AND operation <> ''
			AND due_at IS NULL
		)
	) NOT VALID;

ALTER TABLE jobs VALIDATE CONSTRAINT jobs_triggering_actor_check;
