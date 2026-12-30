SET LOCAL lock_timeout='2s';

-- Provenance of the active suppression ('shared', 'byo', or 'manual'; NULL for pre-migration, self-hosted or
-- operator rows). Nullable without a default: metadata-only, no rewrite of audience_contacts.
ALTER TABLE audience_contacts ADD COLUMN IF NOT EXISTS suppression_source text;

-- Self-serve suppression lift ledger (POST /v1/suppressions/{email}/lift).
-- Matches other audience_* tables: workspace_id is scoped text without a workspaces FK so self-hosted installs work.
-- Enforces a 30-day per-address cooldown in the route and at most one self-serve hard_bounce lift ever per address.
CREATE TABLE audience_suppression_lifts (
  id text PRIMARY KEY,
  workspace_id text NOT NULL,
  email text NOT NULL,
  lifted_reason text NOT NULL CONSTRAINT audience_suppression_lifts_reason
    CHECK (lifted_reason IN ('hard_bounce', 'soft_bounce', 'transient', 'email_validation')),
  note text NOT NULL CONSTRAINT audience_suppression_lifts_note_length
    CHECK (char_length(note) BETWEEN 10 AND 500),
  lifted_by text NOT NULL,
  lifted_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audience_suppression_lifts_lookup ON audience_suppression_lifts (workspace_id, email, lifted_at DESC);
CREATE UNIQUE INDEX audience_suppression_lifts_hard_bounce_once
  ON audience_suppression_lifts (workspace_id, email) WHERE lifted_reason = 'hard_bounce';

-- Releases held inbound messages ('quota' up to 500, 'expired' up to 200) oldest first after PATCH /v1/inboxes/{id}
-- raises/clears limits or extends an ephemeral inbox's expiresAt into the future.
-- Lock order matches inbox_end: mailboxes first, then inbox_state, then mailbox_messages/folders/entries/threads.
-- inbox_state.messages and inbox_state.bytes already include held mail, so only held, held_since, unread and modseq
-- change; quota checks compare against delivered (non-held) messages and bytes. Expired rows that do not fit within
-- the inbox's quota are converted to held_reason = 'quota' in FIFO order. Never releases quarantined/virus-failed
-- rows or any other held_reason, and does not emit message.received webhooks.
CREATE OR REPLACE FUNCTION inbox_release_held(
  wid text,
  bid text,
  release_expired boolean,
  release_quota boolean
) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  b mailboxes;
  s inbox_state;
  r record;
  reasons text[] := ARRAY[]::text[];
  reason text;
  batch_cap int;
  delivered_msgs bigint;
  delivered_bytes bigint := 0;
  held_bytes bigint := 0;
  check_bytes boolean;
  overflow boolean := false;
  stamp bigint;
  dest text;
  released int := 0;
  released_unread int := 0;
  threads text[] := ARRAY[]::text[];
  tid text;
BEGIN
  SELECT * INTO b FROM mailboxes
  WHERE workspace_id = wid AND id = bid AND kind = 'inbox'
    AND (delete_after IS NULL OR delete_after > statement_timestamp())
  FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;

  SELECT * INTO s FROM inbox_state
  WHERE inbox_id = bid AND workspace_id = wid
  FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;

  IF coalesce(release_quota, false) THEN
    reasons := array_append(reasons, 'quota'::text);
  END IF;
  IF coalesce(release_expired, false) AND b.retention_mode = 'ephemeral' THEN
    reasons := array_append(reasons, 'expired'::text);
  END IF;

  IF s.held <= 0 OR array_length(reasons, 1) IS NULL OR (b.expires_at IS NOT NULL AND b.expires_at <= now()) THEN
    RETURN inbox_view(b);
  END IF;

  delivered_msgs := greatest(s.messages - s.held, 0);
  check_bytes := b.quota_bytes IS NOT NULL AND s.bytes > b.quota_bytes;
  IF check_bytes THEN
    SELECT coalesce(sum(coalesce(m.size_bytes, 0)), 0)::bigint INTO held_bytes
    FROM mailbox_messages l
    JOIN mail_messages m ON m.id = l.message_id
    WHERE l.mailbox_id = bid AND l.held_reason IS NOT NULL;
    delivered_bytes := greatest(s.bytes - held_bytes, 0);
  END IF;

  stamp := s.modseq;

  FOREACH reason IN ARRAY reasons LOOP
    batch_cap := CASE WHEN reason = 'expired' THEN 200 ELSE 500 END;
    FOR r IN
      SELECT l.message_id, l.thread_id, l.direction, l.read, l.received_at, l.labels,
             coalesce(m.size_bytes, 0)::bigint AS size_bytes, m.spam
      FROM mailbox_messages l
      JOIN mail_messages m ON m.id = l.message_id
      WHERE l.mailbox_id = bid AND l.workspace_id = wid AND l.held_reason = reason
        AND m.status <> 'quarantined'
        AND (m.verdicts->>'virus' = 'PASS' OR (m.verdicts->>'simulated' = 'true' AND m.verdicts->>'virus' IS NULL))
        AND NOT ('quarantined' = ANY(l.labels))
      ORDER BY l.received_at ASC, l.message_id ASC
      LIMIT batch_cap
    LOOP
      IF overflow
         OR (b.quota_messages IS NOT NULL AND delivered_msgs + 1 > b.quota_messages)
         OR (check_bytes AND delivered_bytes + r.size_bytes > b.quota_bytes) THEN
        IF reason = 'expired' THEN
          overflow := true;
          UPDATE mailbox_messages
          SET held_reason = 'quota'
          WHERE mailbox_id = bid AND message_id = r.message_id AND held_reason = 'expired';
          CONTINUE;
        END IF;
        overflow := true;
        EXIT;
      END IF;

      stamp := stamp + 1;
      UPDATE mailbox_messages
      SET held_reason = NULL,
          modseq = stamp,
          inbox_seq = nextval(pg_get_serial_sequence('mailbox_events', 'seq'))
      WHERE mailbox_id = bid AND message_id = r.message_id AND held_reason = reason;
      IF NOT FOUND THEN
        stamp := stamp - 1;
        CONTINUE;
      END IF;

      dest := CASE
        WHEN r.direction = 'outbound' THEN 'sent'
        WHEN 'spam' = ANY(r.labels) OR (r.spam AND NOT 'guard-allowed' = ANY(r.labels)) THEN 'junk'
        ELSE 'inbox'
      END;
      IF NOT EXISTS (SELECT 1 FROM inbox_folders WHERE inbox_id = bid AND role = dest) THEN
        PERFORM inbox_seed_folders(bid);
      END IF;
      IF NOT EXISTS (SELECT 1 FROM inbox_entries WHERE inbox_id = bid AND message_id = r.message_id) THEN
        PERFORM inbox_add_entry(bid, r.message_id, dest, stamp, r.read, r.received_at);
      END IF;

      IF r.thread_id IS NOT NULL THEN
        INSERT INTO mailbox_threads(mailbox_id, thread_id, workspace_id, message_count, unread_count, last_message_at, last_inbound_at, spam, labels)
        VALUES (bid, r.thread_id, wid, 1, (NOT r.read)::int, r.received_at,
                CASE WHEN r.direction = 'inbound' THEN r.received_at END, dest = 'junk', r.labels)
        ON CONFLICT (mailbox_id, thread_id) DO NOTHING;
        IF NOT r.thread_id = ANY(threads) THEN
          threads := array_append(threads, r.thread_id);
        END IF;
      END IF;

      delivered_msgs := delivered_msgs + 1;
      IF check_bytes THEN
        delivered_bytes := delivered_bytes + r.size_bytes;
      END IF;
      released := released + 1;
      IF NOT r.read THEN
        released_unread := released_unread + 1;
      END IF;
    END LOOP;
  END LOOP;

  IF released > 0 THEN
    UPDATE inbox_state
    SET modseq = stamp,
        held = greatest(held - released, 0),
        held_since = CASE WHEN greatest(held - released, 0) = 0 THEN NULL ELSE held_since END,
        unread = CASE WHEN unread IS NULL THEN NULL ELSE unread + released_unread END
    WHERE inbox_id = bid AND workspace_id = wid;

    FOREACH tid IN ARRAY threads LOOP
      PERFORM inbox_refresh_thread(bid, tid);
    END LOOP;
  END IF;

  RETURN inbox_view(b);
END $$;
