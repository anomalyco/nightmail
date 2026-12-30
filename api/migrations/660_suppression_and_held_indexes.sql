-- bane:no-transaction
-- Fast oldest-first lookup and held-byte sum when PATCH /v1/inboxes/{id} releases held inbound mail (inbox_release_held).
CREATE INDEX CONCURRENTLY IF NOT EXISTS mailbox_messages_held_queue ON mailbox_messages (mailbox_id, received_at, message_id) WHERE held_reason IS NOT NULL;
-- Fast cross-workspace complaint check before self-serve suppression lift (mirrors 498's audience_contacts_hard_bounced).
CREATE INDEX CONCURRENTLY IF NOT EXISTS audience_contacts_complained ON audience_contacts (email) WHERE suppressed AND suppression_reason = 'complaint';
