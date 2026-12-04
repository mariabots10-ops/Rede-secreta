import { sha256, normalizeCode } from './crypto.js';
import { HttpError } from './errors.js';
import { audit } from './audit.js';

export async function acceptContactInvitation(client, code, userId, ip) {
  const { rows: [invite] } = await client.query(
    `SELECT id, created_by FROM contact_invitations
      WHERE token_hash = $1 AND status = 'ACTIVE' AND expires_at > now()
      FOR UPDATE`,
    [sha256(normalizeCode(code))],
  );
  if (!invite) throw new HttpError(400, 'Convite inválido ou expirado');
  if (invite.created_by === userId) throw new HttpError(400, 'Não pode aceitar o próprio convite');

  const { rowCount: activeInviter } = await client.query(
    "SELECT 1 FROM users WHERE id = $1 AND status = 'ACTIVE' AND deleted_at IS NULL",
    [invite.created_by],
  );
  if (!activeInviter) throw new HttpError(400, 'O convite já não está disponível');
  const { rowCount: blocked } = await client.query(
    `SELECT 1 FROM user_blocks
      WHERE (blocker_id = $1 AND blocked_id = $2) OR (blocker_id = $2 AND blocked_id = $1)`,
    [invite.created_by, userId],
  );
  if (blocked) throw new HttpError(403, 'Não é possível aceitar este convite');

  const low = [invite.created_by, userId].sort()[0];
  const high = [invite.created_by, userId].sort()[1];
  const { rows: [existing] } = await client.query(
    'SELECT status FROM contact_relationships WHERE user_low = $1 AND user_high = $2 FOR UPDATE',
    [low, high],
  );
  if (existing?.status === 'ACCEPTED') throw new HttpError(409, 'Este contacto já está na sua lista');

  await client.query(
    `UPDATE contact_invitations SET status = 'USED', used_by = $2, used_at = now() WHERE id = $1`,
    [invite.id, userId],
  );
  await client.query(
    `INSERT INTO contact_relationships(user_low, user_high, created_by, status)
     VALUES($1, $2, $3, 'ACCEPTED')
     ON CONFLICT (user_low, user_high)
     DO UPDATE SET created_by = EXCLUDED.created_by, status = 'ACCEPTED', updated_at = now()`,
    [low, high, invite.created_by],
  );
  await audit(client, { actor: userId, action: 'CONTACT_INVITE_ACCEPTED', targetType: 'user', targetId: invite.created_by, ip });
  return { contact_id: invite.created_by, invitation_id: invite.id };
}
