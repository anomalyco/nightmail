SET LOCAL lock_timeout='2s';
-- Flows (src/flows/enroll.ts): replace the 30-enrollment lifetime pilot cap with a per-UTC-day enrollment counter,
-- paired with the live active-enrollment cap counted from flow_enrollments_open. Kept on flow_workspace_usage so
-- workspace erasure, lock order and the set of flow tables stay unchanged, and one row per workspace needs no
-- retention sweep. Deleting a contact removes its open enrollment (freeing an active slot) without refunding today's
-- daily count.
--
-- On a live database: flow_workspace_usage is empty while NIGHTMAIL_FLOWS is off (and has no live readers or writers
-- while off). Both defaults are immutable constants, so Postgres updates metadata only and rewrites no rows.
ALTER TABLE flow_workspace_usage
  ADD COLUMN day date NOT NULL DEFAULT '1970-01-01'::date,
  ADD COLUMN daily_enrollments integer NOT NULL DEFAULT 0 CONSTRAINT flow_workspace_usage_daily_positive CHECK (daily_enrollments >= 0),
  DROP COLUMN pilot_enrollments;
