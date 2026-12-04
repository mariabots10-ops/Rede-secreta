ALTER TABLE user_profiles
  ADD COLUMN phone_e164_enc text,
  ADD COLUMN phone_lookup_hash text,
  ADD COLUMN email_enc text,
  ADD COLUMN email_lookup_hash text,
  ADD COLUMN show_phone boolean NOT NULL DEFAULT false,
  ADD COLUMN show_email boolean NOT NULL DEFAULT false;

ALTER TABLE applications
  ADD COLUMN phone_e164_enc text,
  ADD COLUMN phone_lookup_hash text,
  ALTER COLUMN phone_e164 DROP NOT NULL;

ALTER TABLE invitations
  ADD COLUMN phone_e164_enc text,
  ADD COLUMN phone_lookup_hash text;

ALTER TABLE invitations DROP CONSTRAINT IF EXISTS invitations_check;
ALTER TABLE invitations ADD CONSTRAINT invitations_phone_ck
  CHECK (kind <> 'PHONE' OR phone_e164 IS NOT NULL OR phone_e164_enc IS NOT NULL);

ALTER TABLE email_verification_tokens
  ADD COLUMN email_lookup_hash text,
  ALTER COLUMN email DROP NOT NULL;

CREATE UNIQUE INDEX user_profiles_email_lookup_hash_uq
  ON user_profiles(email_lookup_hash) WHERE email_lookup_hash IS NOT NULL;
CREATE INDEX applications_phone_lookup_hash_idx
  ON applications(phone_lookup_hash) WHERE phone_lookup_hash IS NOT NULL;
CREATE INDEX invitations_phone_lookup_hash_idx
  ON invitations(phone_lookup_hash) WHERE phone_lookup_hash IS NOT NULL;
CREATE INDEX email_verification_tokens_lookup_idx
  ON email_verification_tokens(user_id, email_lookup_hash, created_at DESC);