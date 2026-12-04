ALTER TABLE user_profiles
  ADD COLUMN email text,
  ADD COLUMN email_verified_at timestamptz,
  ADD COLUMN avatar_emoji text NOT NULL DEFAULT '🧭'
    CHECK (char_length(avatar_emoji) BETWEEN 1 AND 16);

CREATE UNIQUE INDEX user_profiles_email_uq ON user_profiles(lower(email)) WHERE email IS NOT NULL;

CREATE TABLE email_verification_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  email text NOT NULL,
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX email_verification_tokens_user_idx ON email_verification_tokens(user_id, created_at DESC);

CREATE TABLE password_reset_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX password_reset_tokens_user_idx ON password_reset_tokens(user_id, created_at DESC);

CREATE TABLE user_restrictions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  kind text NOT NULL CHECK (kind IN ('BLOCK', 'BAN')),
  reason text NOT NULL CHECK (char_length(reason) BETWEEN 3 AND 500),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  lifted_by uuid REFERENCES users(id),
  lifted_at timestamptz
);
CREATE UNIQUE INDEX user_restrictions_active_uq ON user_restrictions(user_id) WHERE lifted_at IS NULL;

CREATE TABLE account_deletion_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED')),
  request_reason text NOT NULL CHECK (char_length(request_reason) BETWEEN 3 AND 500),
  decision_reason text,
  requested_at timestamptz NOT NULL DEFAULT now(),
  handled_by uuid REFERENCES users(id),
  handled_at timestamptz
);
CREATE UNIQUE INDEX account_deletion_requests_pending_uq ON account_deletion_requests(user_id) WHERE status = 'PENDING';
CREATE INDEX account_deletion_requests_status_idx ON account_deletion_requests(status, requested_at);
