-- true é o valor legado: todos os anexos existentes continuam a ser cifrados.
ALTER TABLE private_attachments
  ADD COLUMN encrypted boolean NOT NULL DEFAULT true;

ALTER TABLE private_messages
  ADD COLUMN attachment_metadata jsonb NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE private_messages DROP CONSTRAINT private_messages_content_ck;
ALTER TABLE private_messages ADD CONSTRAINT private_messages_content_ck CHECK (
  (body IS NOT NULL AND encrypted_payload IS NULL)
  OR (body IS NULL AND encrypted_payload IS NOT NULL)
  OR (body IS NULL AND encrypted_payload IS NULL
      AND deleted_at IS NOT NULL)
  OR (body IS NULL AND encrypted_payload IS NULL
      AND cardinality(attachment_ids) > 0
      AND jsonb_array_length(attachment_metadata) > 0)
);

DO $$
DECLARE existing_constraint record;
BEGIN
  FOR existing_constraint IN
    SELECT conname
      FROM pg_constraint
     WHERE conrelid = 'private_attachments'::regclass
       AND contype = 'c'
  LOOP
    EXECUTE format('ALTER TABLE private_attachments DROP CONSTRAINT %I', existing_constraint.conname);
  END LOOP;
END $$;

ALTER TABLE private_attachments
  ADD CONSTRAINT private_attachments_content_size_ck CHECK (
    (encrypted AND ciphertext_size BETWEEN 17 AND 10485776)
    OR (NOT encrypted AND ciphertext_size BETWEEN 1 AND 10485760)
  ),
  ADD CONSTRAINT private_attachments_octet_size_ck CHECK (octet_length(ciphertext) = ciphertext_size);

-- REVERSÃO MANUAL, depois de retirar o código que cria anexos em claro:
-- ALTER TABLE private_messages DROP CONSTRAINT private_messages_content_ck;
-- ALTER TABLE private_messages ADD CONSTRAINT private_messages_content_ck CHECK (
--   (body IS NOT NULL AND encrypted_payload IS NULL)
--   OR (body IS NULL AND encrypted_payload IS NOT NULL)
--   OR (body IS NULL AND encrypted_payload IS NULL AND deleted_at IS NOT NULL)
-- );
-- ALTER TABLE private_messages DROP COLUMN attachment_metadata;
-- ALTER TABLE private_attachments DROP CONSTRAINT private_attachments_content_size_ck;
-- ALTER TABLE private_attachments DROP CONSTRAINT private_attachments_octet_size_ck;
-- ALTER TABLE private_attachments DROP COLUMN encrypted;
-- ALTER TABLE private_attachments ADD CONSTRAINT private_attachments_ciphertext_size_check
--   CHECK (ciphertext_size BETWEEN 17 AND 10485776);
-- ALTER TABLE private_attachments ADD CONSTRAINT private_attachments_octet_size_ck
--   CHECK (octet_length(ciphertext) = ciphertext_size);
