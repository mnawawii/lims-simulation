-- Migration 002 (DOWN): Rollback Phase 3 Lineage & Storage Hierarchy
-- WARNING: Always take a pg_dump backup before rolling back in non-test environments.

DROP TABLE IF EXISTS item_storage_events;
DROP INDEX IF EXISTS idx_items_unique_box_slot;
DROP TABLE IF EXISTS biospecimen_items;
DROP TABLE IF EXISTS storage_boxes;
DROP TABLE IF EXISTS shelves;
DROP TABLE IF EXISTS freezers;
