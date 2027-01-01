SET LOCAL lock_timeout='2s';
-- Runtime controls (src/operator/controls/) may stay in force for up to 30 days instead of 24 hours.
-- Each control sets its own default and ceiling below that. Widening only: existing rows still pass.
-- In hours, as make_interval(mins => ...) counts them, so a daylight-saving change cannot shorten the limit.
ALTER TABLE runtime_overrides DROP CONSTRAINT IF EXISTS runtime_overrides_check;
ALTER TABLE runtime_overrides ADD CONSTRAINT runtime_overrides_expiry
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '720 hours');
