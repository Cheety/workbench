ALTER TABLE role_rights DROP CONSTRAINT role_rights_right_name_check;

ALTER TABLE role_rights
	ADD CONSTRAINT role_rights_right_name_check CHECK (right_name ~ '^(core|[a-z0-9]+(-[a-z0-9]+)*/[a-z0-9]+(-[a-z0-9]+)*)(\.[a-z][a-z0-9-]*)+$') NOT VALID;

ALTER TABLE role_rights VALIDATE CONSTRAINT role_rights_right_name_check;

ALTER TABLE service_accounts DROP CONSTRAINT service_accounts_plugin_name_check;

ALTER TABLE service_accounts
	ADD CONSTRAINT service_accounts_plugin_name_check CHECK (length(plugin) <= 55 AND plugin ~ '^[a-z0-9]+(-[a-z0-9]+)*/[a-z0-9]+(-[a-z0-9]+)*$') NOT VALID;

ALTER TABLE service_accounts VALIDATE CONSTRAINT service_accounts_plugin_name_check;

ALTER TABLE layouts DROP CONSTRAINT layouts_layout_plugin_check;

ALTER TABLE layouts
	ADD CONSTRAINT layouts_layout_plugin_check CHECK (length(layout_plugin) <= 55 AND layout_plugin ~ '^[a-z0-9]+(-[a-z0-9]+)*/[a-z0-9]+(-[a-z0-9]+)*$') NOT VALID;

ALTER TABLE layouts VALIDATE CONSTRAINT layouts_layout_plugin_check;

ALTER TABLE workspace_layouts DROP CONSTRAINT workspace_layouts_layout_plugin_check;

ALTER TABLE workspace_layouts
	ADD CONSTRAINT workspace_layouts_layout_plugin_check CHECK (length(layout_plugin) <= 55 AND layout_plugin ~ '^[a-z0-9]+(-[a-z0-9]+)*/[a-z0-9]+(-[a-z0-9]+)*$') NOT VALID;

ALTER TABLE workspace_layouts VALIDATE CONSTRAINT workspace_layouts_layout_plugin_check;

ALTER TABLE instance_setting_values DROP CONSTRAINT instance_setting_values_setting_check;

ALTER TABLE instance_setting_values
	ADD CONSTRAINT instance_setting_values_setting_check CHECK (setting ~ '^(core|[a-z0-9]+(-[a-z0-9]+)*/[a-z0-9]+(-[a-z0-9]+)*)\.[a-z][a-zA-Z0-9]*$') NOT VALID;

ALTER TABLE instance_setting_values VALIDATE CONSTRAINT instance_setting_values_setting_check;

ALTER TABLE workspace_setting_values DROP CONSTRAINT workspace_setting_values_setting_check;

ALTER TABLE workspace_setting_values
	ADD CONSTRAINT workspace_setting_values_setting_check CHECK (setting ~ '^(core|[a-z0-9]+(-[a-z0-9]+)*/[a-z0-9]+(-[a-z0-9]+)*)\.[a-z][a-zA-Z0-9]*$') NOT VALID;

ALTER TABLE workspace_setting_values VALIDATE CONSTRAINT workspace_setting_values_setting_check;

ALTER TABLE user_setting_values DROP CONSTRAINT user_setting_values_setting_check;

ALTER TABLE user_setting_values
	ADD CONSTRAINT user_setting_values_setting_check CHECK (setting ~ '^(core|[a-z0-9]+(-[a-z0-9]+)*/[a-z0-9]+(-[a-z0-9]+)*)\.[a-z][a-zA-Z0-9]*$') NOT VALID;

ALTER TABLE user_setting_values VALIDATE CONSTRAINT user_setting_values_setting_check;

ALTER TABLE setting_locks DROP CONSTRAINT setting_locks_setting_check;

ALTER TABLE setting_locks
	ADD CONSTRAINT setting_locks_setting_check CHECK (setting ~ '^(core|[a-z0-9]+(-[a-z0-9]+)*/[a-z0-9]+(-[a-z0-9]+)*)\.[a-z][a-zA-Z0-9]*$') NOT VALID;

ALTER TABLE setting_locks VALIDATE CONSTRAINT setting_locks_setting_check;

ALTER TABLE audit_entries DROP CONSTRAINT audit_entries_setting_check;

ALTER TABLE audit_entries
	ADD CONSTRAINT audit_entries_setting_check CHECK (setting ~ '^(core|[a-z0-9]+(-[a-z0-9]+)*/[a-z0-9]+(-[a-z0-9]+)*)\.[a-z][a-zA-Z0-9]*$') NOT VALID;

ALTER TABLE audit_entries VALIDATE CONSTRAINT audit_entries_setting_check;

ALTER TABLE shortcuts DROP CONSTRAINT shortcuts_command_check;

ALTER TABLE shortcuts
	ADD CONSTRAINT shortcuts_command_check CHECK (length(command) <= 200 AND command ~ '^(core|[a-z0-9]+(-[a-z0-9]+)*/[a-z0-9]+(-[a-z0-9]+)*)\.[a-z][a-zA-Z0-9]*$') NOT VALID;

ALTER TABLE shortcuts VALIDATE CONSTRAINT shortcuts_command_check;

ALTER TABLE objects DROP CONSTRAINT objects_plugin_check;

ALTER TABLE objects
	ADD CONSTRAINT objects_plugin_check CHECK (length(plugin) <= 55 AND plugin ~ '^[a-z0-9]+(-[a-z0-9]+)*/[a-z0-9]+(-[a-z0-9]+)*$') NOT VALID;

ALTER TABLE objects VALIDATE CONSTRAINT objects_plugin_check;
