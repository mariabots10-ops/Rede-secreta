ALTER TABLE invitations
  ADD COLUMN max_uses integer NOT NULL DEFAULT 1,
  ADD COLUMN uses_count integer NOT NULL DEFAULT 0,
  ADD CONSTRAINT invitations_max_uses_ck CHECK (max_uses BETWEEN 1 AND 100),
  ADD CONSTRAINT invitations_uses_count_ck CHECK (uses_count >= 0 AND uses_count <= max_uses);

ALTER TABLE invitations DROP CONSTRAINT invitations_status_check;
ALTER TABLE invitations ADD CONSTRAINT invitations_status_check
  CHECK (status IN ('ACTIVE', 'USED', 'EXPIRED', 'REVOKED'));

UPDATE invitations
SET uses_count = CASE WHEN status = 'USED' THEN 1 ELSE 0 END,
    status = CASE
      WHEN status = 'ACTIVE' AND expires_at <= now() THEN 'EXPIRED'
      ELSE status
    END
WHERE uses_count = 0;

CREATE INDEX invitations_status_expiry_idx ON invitations(status, expires_at);
