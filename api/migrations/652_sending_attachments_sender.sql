SET LOCAL lock_timeout='2s';
-- sending_attachments.sender_id: the child sender whose API key uploaded an attachment (src/senders/, migration 620).
-- NULL is the workspace (root), as for every row before this. Nullable without a default: adding it is metadata only,
-- alone in its migration so it holds no other lock meanwhile.
ALTER TABLE sending_attachments ADD COLUMN IF NOT EXISTS sender_id text;
