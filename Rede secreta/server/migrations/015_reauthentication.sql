ALTER TABLE user_sessions
  ADD COLUMN reauth_required_at timestamptz,
  ADD COLUMN reauth_verified_at timestamptz,
  ADD COLUMN reauth_failed_count integer NOT NULL DEFAULT 0,
  ADD COLUMN reauth_locked_until timestamptz;
