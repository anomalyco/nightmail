-- bane:no-transaction
-- Fast preference-page reads when a workspace has thousands of opt-in (subscribed_by_default = false) topics:
-- - audience_contact_topics_contact: one contact's recorded choices by workspace and contact ID;
-- - audience_topics_default_on: active topics subscribed by default, without scanning unchosen opt-in topics.
CREATE INDEX CONCURRENTLY IF NOT EXISTS audience_contact_topics_contact ON audience_contact_topics (workspace_id, contact_id, topic_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS audience_topics_default_on ON audience_topics (workspace_id, id) WHERE archived_at IS NULL AND subscribed_by_default;
