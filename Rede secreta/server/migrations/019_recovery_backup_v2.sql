-- Cópia de recuperação com chave aleatória (v2), ao lado da cópia antiga derivada da senha.
-- A cópia antiga só é removida por ação explícita e assinada do utilizador, depois de a v2 existir.
ALTER TABLE e2ee_identities ADD COLUMN recovery_backup_v2 jsonb;
ALTER TABLE e2ee_identities ADD COLUMN recovery_backup_v2_signature text;
ALTER TABLE e2ee_identities ADD CONSTRAINT e2ee_identities_backup_v2_ck
  CHECK ((recovery_backup_v2 IS NULL) = (recovery_backup_v2_signature IS NULL));
