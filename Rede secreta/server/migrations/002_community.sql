-- Fase 5: comunidade principal e mensagens coletivas
CREATE TABLE communities (
  id smallserial PRIMARY KEY,
  slug text NOT NULL UNIQUE,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO communities(slug, name) VALUES ('principal', 'Comunidade principal');

CREATE TABLE messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq bigserial NOT NULL UNIQUE,              -- ordem estável para paginação e reconexão
  community_id smallint NOT NULL REFERENCES communities(id),
  author_id uuid NOT NULL REFERENCES users(id),
  client_id uuid NOT NULL,                    -- gerado no cliente: evita duplicados em reenvios
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 4000),
  reply_to uuid REFERENCES messages(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  edited_at timestamptz,
  deleted_at timestamptz,                     -- soft delete: o texto fica retido para moderação
  deleted_by uuid REFERENCES users(id),
  UNIQUE (author_id, client_id)
);
CREATE INDEX messages_feed_idx ON messages(community_id, seq DESC);
CREATE INDEX messages_author_rate_idx ON messages(author_id, created_at DESC);
