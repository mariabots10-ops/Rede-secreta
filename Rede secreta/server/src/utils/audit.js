import { query } from '../db.js';

// Só INSERT: a tabela é imutável por trigger na base de dados.
export function audit(client, { actor = null, action, targetType = null, targetId = null, meta = {}, ip = null }) {
  return (client || { query }).query(
    'INSERT INTO audit_logs(actor_id, action, target_type, target_id, meta, ip) VALUES($1,$2,$3,$4,$5,$6)',
    [actor, action, targetType, targetId ? String(targetId) : null, meta, ip]);
}
