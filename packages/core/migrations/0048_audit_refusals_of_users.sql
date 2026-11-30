ALTER TABLE audit_entries DROP CONSTRAINT audit_entries_reason_check;

ALTER TABLE audit_entries
	ADD CONSTRAINT audit_entries_reason_check CHECK (
		reason IN (
			'workspace_not_found',
			'missing_right',
			'object_not_found',
			'not_object_holder',
			'not_instance_admin',
			'operation_outside_token_scope',
			'workspace_outside_token_scope',
			'instance_outside_token_scope',
			'instance_admin_service_account',
			'token_scope_exceeded',
			'deactivated_service_account',
			'instance_admin_user',
			'deactivated_user'
		)
	) NOT VALID;

ALTER TABLE audit_entries VALIDATE CONSTRAINT audit_entries_reason_check;
