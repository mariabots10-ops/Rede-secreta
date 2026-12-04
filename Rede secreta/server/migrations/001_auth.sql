-- Fase 3: identidade, convites, candidaturas, sessões e auditoria
CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  username text NOT NULL UNIQUE CHECK (username ~ '^[a-z0-9_.]{3,32}$'),
  password_hash text NOT NULL,
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','ACTIVE','SUSPENDED')),
  failed_logins int NOT NULL DEFAULT 0,
  locked_until timestamptz,
  mfa_secret_enc text,
  mfa_enabled boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);

CREATE TABLE user_profiles (
  user_id uuid PRIMARY KEY REFERENCES users(id),
  display_name text NOT NULL CHECK (char_length(display_name) BETWEEN 2 AND 60),
  avatar_url text,
  bio text CHECK (char_length(bio) <= 300),
  phone_e164 text,
  show_branch boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE roles (id smallserial PRIMARY KEY, name text NOT NULL UNIQUE);
CREATE TABLE permissions (id smallserial PRIMARY KEY, code text NOT NULL UNIQUE);
CREATE TABLE role_permissions (
  role_id smallint NOT NULL REFERENCES roles(id),
  permission_id smallint NOT NULL REFERENCES permissions(id),
  PRIMARY KEY (role_id, permission_id)
);
CREATE TABLE user_roles (
  user_id uuid NOT NULL REFERENCES users(id),
  role_id smallint NOT NULL REFERENCES roles(id),
  PRIMARY KEY (user_id, role_id)
);

INSERT INTO roles(name) VALUES ('SUPER_ADMIN'),('ADMIN'),('MODERATOR'),('MEMBER');
INSERT INTO permissions(code) VALUES ('manage_admins'),('manage_roles'),('manage_users'),('manage_invites'),
  ('review_applications'),('moderate_content'),('manage_reports'),('manage_groups'),('view_audit'),('manage_settings');
INSERT INTO role_permissions(role_id, permission_id)
SELECT r.id, p.id FROM roles r JOIN permissions p ON
     r.name = 'SUPER_ADMIN'
  OR (r.name = 'ADMIN' AND p.code IN ('manage_invites','review_applications','manage_users','moderate_content','manage_reports','view_audit'))
  OR (r.name = 'MODERATOR' AND p.code IN ('manage_reports','moderate_content','manage_groups'));

CREATE TABLE invitations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('CODE','PHONE')),
  token_hash text NOT NULL UNIQUE,
  recipient_label text,
  phone_e164 text,
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','USED','REVOKED')),
  delivery_status text NOT NULL DEFAULT 'NOT_SENT',
  expires_at timestamptz NOT NULL,
  created_by uuid NOT NULL REFERENCES users(id),
  used_by uuid REFERENCES users(id),
  used_at timestamptz,
  revoked_by uuid REFERENCES users(id),
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (kind <> 'PHONE' OR phone_e164 IS NOT NULL)
);
CREATE INDEX invitations_status_idx ON invitations(status, expires_at);

CREATE TABLE applications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL UNIQUE REFERENCES users(id),
  invitation_id uuid REFERENCES invitations(id),
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN
    ('PENDING','UNDER_REVIEW','NEEDS_CLARIFICATION','APPROVED','REJECTED','SUSPENDED')),
  full_name text NOT NULL,
  phone_e164 text NOT NULL,
  branch text NOT NULL,
  military_region text NOT NULL,
  grade_category text NOT NULL,
  rank text NOT NULL,
  eligibility_confirmed boolean NOT NULL CHECK (eligibility_confirmed),
  decision_reason text,
  decided_by uuid REFERENCES users(id),
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX applications_status_idx ON applications(status);

CREATE TABLE identity_reviews (
  id bigserial PRIMARY KEY,
  application_id uuid NOT NULL REFERENCES applications(id),
  reviewer_id uuid NOT NULL REFERENCES users(id),
  action text NOT NULL,
  reason text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE user_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  token_hash text NOT NULL UNIQUE,
  csrf_token text NOT NULL,
  ip text,
  user_agent text,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);
CREATE INDEX user_sessions_user_idx ON user_sessions(user_id);

CREATE TABLE audit_logs (
  id bigserial PRIMARY KEY,
  actor_id uuid REFERENCES users(id),
  action text NOT NULL,
  target_type text,
  target_id text,
  meta jsonb NOT NULL DEFAULT '{}',
  ip text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_logs_created_idx ON audit_logs(created_at DESC);

CREATE FUNCTION audit_logs_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'audit_logs é imutável'; END $$;
CREATE TRIGGER audit_logs_no_change BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION audit_logs_immutable();
CREATE TRIGGER audit_logs_no_truncate BEFORE TRUNCATE ON audit_logs
  FOR EACH STATEMENT EXECUTE FUNCTION audit_logs_immutable();
