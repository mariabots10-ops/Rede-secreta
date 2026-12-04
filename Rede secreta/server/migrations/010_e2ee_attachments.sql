ALTER TABLE private_chats ADD COLUMN e2ee_enabled_at timestamptz;
ALTER TABLE private_chat_members ADD COLUMN e2ee_approved_at timestamptz;

ALTER TABLE private_messages ALTER COLUMN body DROP NOT NULL;
ALTER TABLE private_messages ADD COLUMN encrypted_payload jsonb;
ALTER TABLE private_messages ADD COLUMN attachment_ids uuid[] NOT NULL DEFAULT '{}';
ALTER TABLE private_messages ADD CONSTRAINT private_messages_content_ck CHECK (
  (body IS NOT NULL AND encrypted_payload IS NULL)
  OR (body IS NULL AND encrypted_payload IS NOT NULL)
  OR (body IS NULL AND encrypted_payload IS NULL AND deleted_at IS NOT NULL)
);

CREATE TABLE e2ee_identities (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  signing_public_jwk jsonb NOT NULL,
  recovery_backup jsonb,
  recovery_backup_signature text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((recovery_backup IS NULL) = (recovery_backup_signature IS NULL))
);

CREATE TABLE e2ee_devices (
  device_id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES e2ee_identities(user_id) ON DELETE CASCADE,
  encryption_public_jwk jsonb NOT NULL,
  signing_public_jwk jsonb,
  signature text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);
CREATE INDEX e2ee_devices_user_active_idx ON e2ee_devices(user_id, created_at) WHERE revoked_at IS NULL;

CREATE TABLE private_attachments (
  id uuid PRIMARY KEY,
  chat_id uuid NOT NULL REFERENCES private_chats(id) ON DELETE CASCADE,
  author_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  upload_id uuid NOT NULL,
  message_id uuid REFERENCES private_messages(id) ON DELETE CASCADE,
  ciphertext bytea NOT NULL,
  ciphertext_size integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '24 hours',
  UNIQUE (chat_id, author_id, upload_id),
  CHECK (ciphertext_size BETWEEN 17 AND 10485776),
  CHECK (octet_length(ciphertext) = ciphertext_size)
);
CREATE INDEX private_attachments_expiry_idx ON private_attachments(expires_at);
