-- Áudios: a contagem de 24h só começa quando o destinatário reproduz a mensagem.
-- expires_at NULL = contagem parada (áudio ligado a uma mensagem, ainda por ouvir).
ALTER TABLE private_attachments ALTER COLUMN expires_at DROP NOT NULL;
ALTER TABLE private_attachments ADD COLUMN first_played_at timestamptz;
ALTER TABLE private_attachments ADD COLUMN played_by uuid REFERENCES users(id) ON DELETE SET NULL;
UPDATE private_attachments
   SET expires_at = NULL
 WHERE playback_enabled = true AND message_id IS NOT NULL AND first_played_at IS NULL;
