SET LOCAL lock_timeout='2s';
-- Records which provenMailbox method set nightmail_users.mailbox_proved ('email', 'google', or 'support_link').
-- Nullable without a default (metadata-only): older self-hosted rows written from email_verified alone stay NULL
-- and are ignored for self-hosted forward auto-preverification, without clearing valid Hosted proofs.
ALTER TABLE nightmail_users ADD COLUMN IF NOT EXISTS mailbox_proved_via text;
