SET LOCAL lock_timeout='2s';
-- Flows (src/flows/enroll.ts): replace the 30-enrollment lifetime pilot cap with a per-UTC-day enrollment counter,
-- paired with the live active-enrollment cap counted from flow_enrollments_open. Kept on flow_workspace_usage so
-- workspace erasure, lock order and the set of flow tables stay unchanged, and one row per workspace needs no
-- retention sweep. Deleting a contact removes its open enrollment (freeing an active slot) without refunding today's
-- daily count.
--
-- Rollback safety: pilot_enrollments is retained with DEFAULT 0 (rather than dropped here) so a rollback or rolling
-- deploy never hits 42703 while new inserts omit it; drop it in a later release. All three changes are metadata-only
-- (immutable constant defaults) and rewrite no rows.
ALTER TABLE flow_workspace_usage
  ALTER COLUMN pilot_enrollments SET DEFAULT 0,
  ADD COLUMN day date NOT NULL DEFAULT '1970-01-01'::date,
  ADD COLUMN daily_enrollments integer NOT NULL DEFAULT 0 CONSTRAINT flow_workspace_usage_daily_positive CHECK (daily_enrollments >= 0);
