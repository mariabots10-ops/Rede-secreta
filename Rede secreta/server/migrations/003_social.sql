-- Fase 6: reações, conversas privadas, bloqueios e denúncias
CREATE TABLE private_chats (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  pair_key text NOT NULL UNIQUE,              -- ids ordenados: garante uma só conversa por par
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE private_chat_members (
  chat_id uuid NOT NULL REFERENCES private_chats(id),
  user_id uuid NOT NULL REFERENCES users(id),
  muted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (chat_id, user_id)
);
CREATE INDEX private_chat_members_user_idx ON private_chat_members(user_id);

CREATE TABLE private_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq bigserial NOT NULL UNIQUE,
  chat_id uuid NOT NULL REFERENCES private_chats(id),
  author_id uuid NOT NULL REFERENCES users(id),
  client_id uuid NOT NULL,
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 4000),
  reply_to uuid REFERENCES private_messages(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  edited_at timestamptz,
  delivered_at timestamptz,                   -- conversas 1:1: um só destinatário, por isso o recibo vive aqui
  read_at timestamptz,
  deleted_at timestamptz,
  deleted_by uuid REFERENCES users(id),
  UNIQUE (author_id, client_id)
);
CREATE INDEX private_messages_chat_idx ON private_messages(chat_id, seq DESC);
CREATE INDEX private_messages_author_rate_idx ON private_messages(author_id, created_at DESC);

CREATE TABLE reactions (
  id bigserial PRIMARY KEY,
  message_id uuid REFERENCES messages(id),
  private_message_id uuid REFERENCES private_messages(id),
  user_id uuid NOT NULL REFERENCES users(id),
  emoji text NOT NULL CHECK (char_length(emoji) <= 8),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((message_id IS NULL) <> (private_message_id IS NULL))
);
-- uma reação por pessoa e por tipo de emoji
CREATE UNIQUE INDEX reactions_community_uq ON reactions(message_id, user_id, emoji) WHERE message_id IS NOT NULL;
CREATE UNIQUE INDEX reactions_private_uq ON reactions(private_message_id, user_id, emoji) WHERE private_message_id IS NOT NULL;

CREATE TABLE user_blocks (
  blocker_id uuid NOT NULL REFERENCES users(id),
  blocked_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (blocker_id, blocked_id),
  CHECK (blocker_id <> blocked_id)
);
CREATE INDEX user_blocks_blocked_idx ON user_blocks(blocked_id);

CREATE TABLE message_reports (
  id bigserial PRIMARY KEY,
  reporter_id uuid NOT NULL REFERENCES users(id),
  reported_user_id uuid NOT NULL REFERENCES users(id),
  message_kind text NOT NULL CHECK (message_kind IN ('user','community_message','private_message')),
  message_id uuid,
  snapshot text,                              -- só a mensagem denunciada, nunca a conversa
  reason text NOT NULL CHECK (reason IN ('SPAM','ABUSE','HARASSMENT','CLASSIFIED_INFO','OTHER')),
  details text CHECK (char_length(details) <= 1000),
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','RESOLVED','DISMISSED')),
  handled_by uuid REFERENCES users(id),
  handled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX message_reports_status_idx ON message_reports(status, created_at);
