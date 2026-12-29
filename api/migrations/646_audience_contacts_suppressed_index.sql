-- bane:no-transaction
-- Fast workspace-scoped suppression listings (including soft-deleted retained-suppression contacts) in deterministic
-- ID order without scanning unsuppressed contacts, both unfiltered and filtered by suppression_reason.
CREATE INDEX CONCURRENTLY IF NOT EXISTS audience_contacts_suppressed ON audience_contacts (workspace_id, id) WHERE suppressed;
CREATE INDEX CONCURRENTLY IF NOT EXISTS audience_contacts_suppressed_reason ON audience_contacts (workspace_id, suppression_reason, id) WHERE suppressed;
