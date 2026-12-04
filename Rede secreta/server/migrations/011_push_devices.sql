CREATE TABLE push_devices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_id uuid NOT NULL REFERENCES user_sessions(id) ON DELETE CASCADE,
  device_token text NOT NULL UNIQUE,
  platform text NOT NULL CHECK (platform = 'android'),
  device_name text NOT NULL DEFAULT 'Android' CHECK (char_length(device_name) BETWEEN 1 AND 100),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);

CREATE INDEX push_devices_user_active_idx
  ON push_devices(user_id, updated_at DESC)
  WHERE revoked_at IS NULL;

CREATE INDEX push_devices_session_active_idx
  ON push_devices(session_id)
  WHERE revoked_at IS NULL;
