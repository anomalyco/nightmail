-- bane:no-transaction
-- Fast workspace-scoped suppression listings (including soft-deleted retained-suppression contacts) in deterministic
-- ID order without scanning unsuppressed contacts; INCLUDE (suppression_reason) avoids heap fetches on non-matching
-- all-visible pages when filtering by reason.
CREATE INDEX CONCURRENTLY IF NOT EXISTS audience_contacts_suppressed ON audience_contacts (workspace_id, id) INCLUDE (suppression_reason) WHERE suppressed;
