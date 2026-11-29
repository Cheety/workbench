ALTER TABLE audit_entries DROP CONSTRAINT audit_entries_subject_of_success_check;

ALTER TABLE audit_entries
	ADD CONSTRAINT audit_entries_subject_of_operation_check CHECK (
		(result IN ('succeeded', 'denied') OR member_kind IS NULL)
		AND (result = 'succeeded' OR role_name IS NULL)
	) NOT VALID;

ALTER TABLE audit_entries VALIDATE CONSTRAINT audit_entries_subject_of_operation_check;
