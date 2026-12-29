-- Phase 9: Dashboard, In-App Notifications, Saved Search Views & Master Table Performance Indexes
-- Reversible UP migration

CREATE TABLE IF NOT EXISTS saved_search_views (
  view_id SERIAL PRIMARY KEY,
  name VARCHAR(120) NOT NULL,
  owner_role VARCHAR(48) NOT NULL,
  owner_user VARCHAR(120) NOT NULL,
  filters_jsonb JSONB NOT NULL DEFAULT '{}'::jsonb,
  columns_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  is_shared BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_saved_search_views_owner
  ON saved_search_views (owner_role, owner_user);

CREATE TABLE IF NOT EXISTS notification_acknowledgements (
  ack_id SERIAL PRIMARY KEY,
  notif_key VARCHAR(200) NOT NULL,
  actor_id VARCHAR(120) NOT NULL,
  actor_role VARCHAR(48) NOT NULL,
  acknowledged_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (notif_key, actor_id)
);

CREATE INDEX IF NOT EXISTS idx_notif_ack_actor
  ON notification_acknowledgements (actor_id, acknowledged_at DESC);

-- Performance indexes for 5,000+ sample master table search, pagination, and dashboard aggregation
CREATE INDEX IF NOT EXISTS idx_samples_stage_status_received
  ON samples (current_stage_key, workflow_status, received_at DESC);

CREATE INDEX IF NOT EXISTS idx_samples_mtb_received
  ON samples (mtb_status, received_at DESC);

CREATE INDEX IF NOT EXISTS idx_samples_received_desc
  ON samples (received_at DESC, sample_id ASC);

CREATE INDEX IF NOT EXISTS idx_sample_results_latest
  ON sample_results (sample_id, result_type, version_no DESC);
