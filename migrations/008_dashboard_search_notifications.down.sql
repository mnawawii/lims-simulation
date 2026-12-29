-- Phase 9: Dashboard, In-App Notifications, Saved Search Views & Performance Indexes
-- Reversible DOWN migration

DROP INDEX IF EXISTS idx_sample_results_latest;
DROP INDEX IF EXISTS idx_samples_received_desc;
DROP INDEX IF EXISTS idx_samples_mtb_received;
DROP INDEX IF EXISTS idx_samples_stage_status_received;
DROP TABLE IF EXISTS notification_acknowledgements;
DROP TABLE IF EXISTS saved_search_views;
