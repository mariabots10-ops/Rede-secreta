INSERT INTO roles(name) VALUES ('PRIVATE_CONTACT') ON CONFLICT (name) DO NOTHING;

CREATE TABLE contact_invitations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash text NOT NULL UNIQUE,
  created_by uuid NOT NULL REFERENCES users(id),
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'USED', 'REVOKED', 'REJECTED')),
  expires_at timestamptz NOT NULL,
  used_by uuid REFERENCES users(id),
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);
CREATE INDEX contact_invitations_owner_idx ON contact_invitations(created_by, created_at DESC);
CREATE INDEX contact_invitations_active_idx ON contact_invitations(status, expires_at);

CREATE TABLE contact_relationships (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_low uuid NOT NULL REFERENCES users(id),
  user_high uuid NOT NULL REFERENCES users(id),
  created_by uuid NOT NULL REFERENCES users(id),
  status text NOT NULL DEFAULT 'ACCEPTED' CHECK (status IN ('ACCEPTED', 'REVOKED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (user_low < user_high),
  UNIQUE (user_low, user_high)
);
CREATE INDEX contact_relationships_high_idx ON contact_relationships(user_high, status);

INSERT INTO contact_relationships(user_low, user_high, created_by)
SELECT DISTINCT first_member.user_id, second_member.user_id, first_member.user_id
  FROM private_chat_members first_member
  JOIN private_chat_members second_member
    ON second_member.chat_id = first_member.chat_id
   AND first_member.user_id < second_member.user_id
ON CONFLICT (user_low, user_high) DO NOTHING;
