SET LOCAL lock_timeout = '2s';

-- Derive feedback lane lag from consumer drain heartbeats and sustained non-empty
-- queue depth instead of Cloudflare Queues' best-effort oldestMessageTimestamp.
-- At most two rows exist ('routine', 'priority'); constant defaults avoid a rewrite.
ALTER TABLE operation_feedback_lag
  ADD COLUMN IF NOT EXISTS drained_at timestamptz,
  ADD COLUMN IF NOT EXISTS fresh_oldest_ms integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS fresh_at timestamptz,
  ADD COLUMN IF NOT EXISTS backlog_since timestamptz;
