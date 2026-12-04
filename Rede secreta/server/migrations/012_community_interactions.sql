CREATE TABLE community_comments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq bigserial NOT NULL UNIQUE,
  message_id uuid NOT NULL REFERENCES messages(id),
  author_id uuid NOT NULL REFERENCES users(id),
  client_id uuid NOT NULL,
  parent_id uuid REFERENCES community_comments(id),
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 4000),
  created_at timestamptz NOT NULL DEFAULT now(),
  edited_at timestamptz,
  deleted_at timestamptz,
  deleted_by uuid REFERENCES users(id),
  UNIQUE (author_id, client_id)
);

CREATE INDEX community_comments_message_idx ON community_comments(message_id, seq DESC);
CREATE INDEX community_comments_parent_idx ON community_comments(parent_id, seq);
CREATE INDEX community_comments_author_idx ON community_comments(author_id, created_at DESC);

ALTER TABLE reactions ADD COLUMN comment_id uuid REFERENCES community_comments(id);
ALTER TABLE reactions DROP CONSTRAINT reactions_check;
ALTER TABLE reactions ADD CONSTRAINT reactions_target_ck CHECK (
  (message_id IS NOT NULL AND private_message_id IS NULL AND comment_id IS NULL)
  OR (message_id IS NULL AND private_message_id IS NOT NULL AND comment_id IS NULL)
  OR (message_id IS NULL AND private_message_id IS NULL AND comment_id IS NOT NULL)
);

CREATE UNIQUE INDEX reactions_comment_uq ON reactions(comment_id, user_id, emoji) WHERE comment_id IS NOT NULL;

ALTER TABLE notifications ADD COLUMN dedupe_key text;
CREATE UNIQUE INDEX notifications_dedupe_key_uq ON notifications(dedupe_key) WHERE dedupe_key IS NOT NULL;