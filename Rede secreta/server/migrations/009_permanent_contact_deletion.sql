ALTER TABLE audit_logs DROP CONSTRAINT audit_logs_actor_id_fkey;
ALTER TABLE message_reports DROP CONSTRAINT message_reports_reporter_id_fkey;
ALTER TABLE message_reports DROP CONSTRAINT message_reports_reported_user_id_fkey;
ALTER TABLE message_reports DROP CONSTRAINT message_reports_handled_by_fkey;
