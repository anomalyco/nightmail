SET LOCAL lock_timeout='2s';
-- A workspace's topic limit: 100 active (non-archived) topics unless an operator set another
-- (PUT /v1/operator/workspaces/{id}/topic-limit, audited). NULL is the default, so the default stays in one place.
-- Lowering it below the current count archives or removes nothing: it only refuses creating or restoring topics until
-- the active count is under it again.
ALTER TABLE workspaces ADD COLUMN topic_limit integer CHECK (topic_limit BETWEEN 1 AND 10000);
CREATE FUNCTION workspace_topic_limit(wid text) RETURNS integer LANGUAGE sql STABLE AS $$
  SELECT coalesce((SELECT topic_limit FROM workspaces WHERE id=wid),100)
$$;
