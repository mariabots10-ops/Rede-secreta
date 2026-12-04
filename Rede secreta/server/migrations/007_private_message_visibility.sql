CREATE TABLE private_message_hidden (
  message_id uuid NOT NULL REFERENCES private_messages(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id),
  hidden_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (message_id, user_id)
);
CREATE INDEX private_message_hidden_user_idx ON private_message_hidden(user_id, hidden_at DESC);
