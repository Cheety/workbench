-- Verification fixture, not a product migration: a later Workbench release that gives core.migrations a NOT NULL
-- column. Core's own inserts get the default; a Snapshot taken before holds no value for it.
ALTER TABLE core.migrations ADD COLUMN applied_by text NOT NULL DEFAULT 'core';
