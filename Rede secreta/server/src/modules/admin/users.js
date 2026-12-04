import { Router } from 'express';
import { z } from 'zod';
import { query, tx } from '../../db.js';
import { audit } from '../../utils/audit.js';
import { HttpError } from '../../utils/errors.js';
import { requirePermission } from '../../middleware/auth.js';
import { events } from '../../utils/events.js';

const r = Router();
r.use(requirePermission('manage_users'));

r.get('/', async (req, res) => {
  const q = z.object({
    q: z.string().trim().max(80).optional(),
    status: z.enum(['PENDING', 'ACTIVE', 'SUSPENDED']).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  }).parse(req.query);
  const search = q.q ? `%${q.q.replace(/[\\%_]/g, '\\$&')}%` : null;
  const { rows } = await query(
    `SELECT u.id, u.username, u.status, u.created_at, p.display_name, p.avatar_emoji,
            a.status AS application_status, ur.kind AS restriction_kind, ur.reason AS restriction_reason,
            COALESCE(array_agg(DISTINCT roles.name) FILTER (WHERE roles.name IS NOT NULL), '{}') AS roles
       FROM users u
       JOIN user_profiles p ON p.user_id = u.id
       LEFT JOIN applications a ON a.user_id = u.id
       LEFT JOIN user_restrictions ur ON ur.user_id = u.id AND ur.lifted_at IS NULL
       LEFT JOIN user_roles user_role ON user_role.user_id = u.id
       LEFT JOIN roles ON roles.id = user_role.role_id
      WHERE u.deleted_at IS NULL AND ($1::text IS NULL OR u.status = $1)
        AND ($2::text IS NULL OR p.display_name ILIKE $2 OR u.username ILIKE $2)
      GROUP BY u.id, p.user_id, a.status, ur.kind, ur.reason
      ORDER BY u.created_at DESC LIMIT $3`,
    [q.status ?? null, search, q.limit]);
  res.json({ users: rows });
});

r.post('/:id/restriction', async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const b = z.object({
    action: z.enum(['BLOCK', 'UNBLOCK', 'BAN', 'UNBAN']),
    reason: z.string().trim().min(3).max(500).optional(),
  }).parse(req.body ?? {});
  const restricting = ['BLOCK', 'BAN'].includes(b.action);
  if (restricting && !b.reason) throw new HttpError(400, 'O motivo é obrigatório');
  if (id === req.user.id) throw new HttpError(400, 'Não pode restringir a sua própria conta');

  const result = await tx(async (c) => {
    const { rows: [target] } = await c.query(
      `SELECT u.status, u.deleted_at, ur.id AS restriction_id, ur.kind AS restriction_kind
         FROM users u
         LEFT JOIN user_restrictions ur ON ur.user_id = u.id AND ur.lifted_at IS NULL
        WHERE u.id = $1 FOR UPDATE OF u`,
      [id]);
    if (!target || target.deleted_at) throw new HttpError(404, 'Utilizador não encontrado');
    const { rows: targetRoles } = await c.query(
      'SELECT r.name FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = $1',
      [id]);
    if (targetRoles.some((role) => ['ADMIN', 'SUPER_ADMIN'].includes(role.name)) && !req.user.roles.includes('SUPER_ADMIN')) {
      throw new HttpError(403, 'Só um super administrador pode gerir contas administrativas');
    }

    if (restricting) {
      if (target.status !== 'ACTIVE' || target.restriction_id) throw new HttpError(409, 'A conta já não está ativa ou possui uma restrição');
      await c.query(
        `INSERT INTO user_restrictions(user_id, kind, reason, created_by) VALUES($1,$2,$3,$4)`,
        [id, b.action, b.reason, req.user.id]);
      await c.query("UPDATE users SET status = 'SUSPENDED', updated_at = now() WHERE id = $1", [id]);
      const { rows: sessions } = await c.query(
        'UPDATE user_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL RETURNING id', [id]);
      await audit(c, { actor: req.user.id, action: `USER_${b.action}`, targetType: 'user', targetId: id, meta: { reason: b.reason }, ip: req.ip });
      return { kind: b.action, sessionIds: sessions.map((session) => session.id) };
    }

    const expected = b.action === 'UNBLOCK' ? 'BLOCK' : 'BAN';
    if (target.status !== 'SUSPENDED' || target.restriction_kind !== expected) {
      throw new HttpError(409, `Não existe uma restrição ${expected === 'BLOCK' ? 'de bloqueio' : 'de banimento'} ativa`);
    }
    await c.query(
      'UPDATE user_restrictions SET lifted_by = $2, lifted_at = now() WHERE id = $1',
      [target.restriction_id, req.user.id]);
    await c.query("UPDATE users SET status = 'ACTIVE', updated_at = now() WHERE id = $1", [id]);
    await audit(c, { actor: req.user.id, action: `USER_${b.action}`, targetType: 'user', targetId: id, meta: { reason: b.reason ?? null }, ip: req.ip });
    return { kind: b.action, sessionIds: [] };
  });
  for (const sessionId of result.sessionIds) events.emit('session.revoked', sessionId);
  if (restricting) events.emit('user.revoked', id);
  res.json({ status: restricting ? 'SUSPENDED' : 'ACTIVE', restriction: restricting ? result.kind : null });
});

r.post('/:id/permanent-delete', async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const b = z.object({
    confirm_username: z.string().trim().min(3).max(32),
    reason: z.string().trim().min(3).max(500),
  }).parse(req.body ?? {});
  if (id === req.user.id) throw new HttpError(400, 'Não pode eliminar a sua própria conta');

  const result = await tx(async (c) => {
    const { rows: [target] } = await c.query(
      'SELECT username, deleted_at FROM users WHERE id = $1 FOR UPDATE',
      [id],
    );
    if (!target || target.deleted_at) throw new HttpError(404, 'Contacto não encontrado');
    const { rows: roles } = await c.query(
      'SELECT r.name FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = $1',
      [id],
    );
    if (roles.length !== 1 || roles[0].name !== 'PRIVATE_CONTACT') {
      throw new HttpError(403, 'A eliminação definitiva só está disponível para contas de contacto privado');
    }
    if (target.username !== b.confirm_username) throw new HttpError(400, 'A confirmação do nome de utilizador não corresponde');

    await audit(c, {
      actor: req.user.id,
      action: 'PRIVATE_CONTACT_PERMANENTLY_DELETED',
      targetType: 'user',
      targetId: id,
      meta: { reason: b.reason },
      ip: req.ip,
    });

    const { rows: sessions } = await c.query(
      'DELETE FROM user_sessions WHERE user_id = $1 RETURNING id',
      [id],
    );
    const { rows: chatRows } = await c.query(
      'SELECT chat_id FROM private_chat_members WHERE user_id = $1',
      [id],
    );
    const chatIds = chatRows.map((row) => row.chat_id);
    if (chatIds.length) {
      await c.query(
        'UPDATE private_messages SET reply_to = NULL WHERE chat_id = ANY($1::uuid[])',
        [chatIds],
      );
      await c.query(
        'DELETE FROM reactions WHERE private_message_id IN (SELECT id FROM private_messages WHERE chat_id = ANY($1::uuid[]))',
        [chatIds],
      );
      await c.query('DELETE FROM private_messages WHERE chat_id = ANY($1::uuid[])', [chatIds]);
      await c.query('DELETE FROM private_chat_members WHERE chat_id = ANY($1::uuid[])', [chatIds]);
      await c.query('DELETE FROM private_chats WHERE id = ANY($1::uuid[])', [chatIds]);
    }
    await c.query('DELETE FROM private_message_hidden WHERE user_id = $1', [id]);
    await c.query('DELETE FROM reactions WHERE user_id = $1', [id]);

    const { rows: authoredMessages } = await c.query('SELECT id FROM messages WHERE author_id = $1', [id]);
    const messageIds = authoredMessages.map((row) => row.id);
    if (messageIds.length) {
      await c.query('UPDATE messages SET reply_to = NULL WHERE reply_to = ANY($1::uuid[])', [messageIds]);
      await c.query('UPDATE message_reports SET message_id = NULL WHERE message_id = ANY($1::uuid[])', [messageIds]);
      await c.query('DELETE FROM reactions WHERE message_id = ANY($1::uuid[])', [messageIds]);
      await c.query('DELETE FROM messages WHERE id = ANY($1::uuid[])', [messageIds]);
    }
    await c.query('UPDATE messages SET deleted_by = NULL WHERE deleted_by = $1', [id]);
    await c.query('UPDATE private_messages SET deleted_by = NULL WHERE deleted_by = $1', [id]);

    await c.query('DELETE FROM contact_relationships WHERE user_low = $1 OR user_high = $1 OR created_by = $1', [id]);
    await c.query('DELETE FROM user_blocks WHERE blocker_id = $1 OR blocked_id = $1', [id]);
    await c.query('DELETE FROM group_members WHERE user_id = $1', [id]);
    await c.query('UPDATE groups SET created_by = NULL WHERE created_by = $1', [id]);
    await c.query('DELETE FROM announcements WHERE author_id = $1', [id]);
    await c.query('DELETE FROM notifications WHERE user_id = $1', [id]);
    await c.query('DELETE FROM notification_preferences WHERE user_id = $1', [id]);
    await c.query('UPDATE invitations SET used_by = NULL WHERE used_by = $1', [id]);
    await c.query('UPDATE invitations SET revoked_by = NULL WHERE revoked_by = $1', [id]);
    await c.query('DELETE FROM invitations WHERE created_by = $1', [id]);
    await c.query('UPDATE contact_invitations SET used_by = NULL WHERE used_by = $1', [id]);
    await c.query('DELETE FROM contact_invitations WHERE created_by = $1', [id]);
    await c.query('UPDATE applications SET decided_by = NULL WHERE decided_by = $1', [id]);
    await c.query('DELETE FROM identity_reviews WHERE reviewer_id = $1 OR application_id IN (SELECT id FROM applications WHERE user_id = $1)', [id]);
    await c.query('DELETE FROM applications WHERE user_id = $1', [id]);
    await c.query('UPDATE user_restrictions SET lifted_by = NULL WHERE lifted_by = $1', [id]);
    await c.query('DELETE FROM user_restrictions WHERE user_id = $1 OR created_by = $1', [id]);
    await c.query('UPDATE account_deletion_requests SET handled_by = NULL WHERE handled_by = $1', [id]);
    await c.query('DELETE FROM account_deletion_requests WHERE user_id = $1', [id]);
    await c.query('DELETE FROM email_verification_tokens WHERE user_id = $1', [id]);
    await c.query('DELETE FROM password_reset_tokens WHERE user_id = $1', [id]);
    await c.query('DELETE FROM user_roles WHERE user_id = $1', [id]);
    await c.query('DELETE FROM user_profiles WHERE user_id = $1', [id]);
    await c.query('DELETE FROM users WHERE id = $1', [id]);
    return { sessionIds: sessions.map((session) => session.id) };
  });
  for (const sessionId of result.sessionIds) events.emit('session.revoked', sessionId);
  events.emit('user.revoked', id);
  res.json({ deleted: true });
});

r.get('/deletion-requests', async (req, res) => {
  const status = z.enum(['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED']).optional().parse(req.query.status);
  const { rows } = await query(
    `SELECT d.id, d.status, d.request_reason, d.requested_at, d.decision_reason, d.handled_at,
            u.id AS user_id, u.username, p.display_name
       FROM account_deletion_requests d
       JOIN users u ON u.id = d.user_id
       JOIN user_profiles p ON p.user_id = u.id
      WHERE ($1::text IS NULL OR d.status = $1)
      ORDER BY d.requested_at DESC LIMIT 100`,
    [status ?? null]);
  res.json({ requests: rows });
});

r.post('/deletion-requests/:id/decision', async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const b = z.object({
    action: z.enum(['APPROVE', 'REJECT']),
    reason: z.string().trim().min(3).max(500).optional(),
  }).parse(req.body ?? {});
  if (b.action === 'REJECT' && !b.reason) throw new HttpError(400, 'O motivo da recusa é obrigatório');

  const result = await tx(async (c) => {
    const { rows: [request] } = await c.query(
      `SELECT d.user_id, d.status, u.username, u.status AS user_status
         FROM account_deletion_requests d JOIN users u ON u.id = d.user_id
        WHERE d.id = $1 FOR UPDATE OF d, u`,
      [id]);
    if (!request) throw new HttpError(404, 'Pedido de exclusão não encontrado');
    if (request.status !== 'PENDING') throw new HttpError(409, 'Este pedido já foi processado');
    if (request.user_id === req.user.id) throw new HttpError(403, 'Não pode aprovar o próprio pedido');
    const { rows: roles } = await c.query(
      `SELECT r.name FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = $1`,
      [request.user_id]);
    if (roles.some((role) => ['ADMIN', 'SUPER_ADMIN'].includes(role.name)) && !req.user.roles.includes('SUPER_ADMIN')) {
      throw new HttpError(403, 'Só um super administrador pode eliminar uma conta administrativa');
    }
    const status = b.action === 'APPROVE' ? 'APPROVED' : 'REJECTED';
    await c.query(
      `UPDATE account_deletion_requests
          SET status = $2, decision_reason = $3, handled_by = $4, handled_at = now()
        WHERE id = $1`,
      [id, status, b.reason ?? null, req.user.id]);
    let sessionIds = [];
    if (b.action === 'APPROVE') {
      const { rows: sessions } = await c.query(
        `UPDATE user_sessions SET revoked_at = now()
          WHERE user_id = $1 AND revoked_at IS NULL RETURNING id`,
        [request.user_id]);
      sessionIds = sessions.map((session) => session.id);
      await c.query(
        `UPDATE users SET username = $2, password_hash = 'ACCOUNT_DELETED', mfa_secret_enc = NULL,
                mfa_enabled = false, failed_logins = 0, locked_until = NULL,
                status = 'SUSPENDED', deleted_at = now(), updated_at = now()
          WHERE id = $1`,
        [request.user_id, `deleted_${request.user_id.replace(/-/g, '').slice(0, 24)}`]);
      await c.query(
        `UPDATE user_profiles SET display_name = 'Conta removida', email = NULL, email_enc = NULL,
          email_lookup_hash = NULL, email_verified_at = NULL, phone_e164 = NULL,
          phone_e164_enc = NULL, phone_lookup_hash = NULL, avatar_url = NULL, bio = NULL,
          show_branch = false, show_phone = false, show_email = false, avatar_emoji = '🧭'
          WHERE user_id = $1`,
        [request.user_id]);
      await c.query(
        `UPDATE applications SET full_name = 'Conta removida', phone_e164 = NULL,
          phone_e164_enc = NULL, phone_lookup_hash = NULL,
                branch = 'REMOVIDO', military_region = 'REMOVIDO', grade_category = 'REMOVIDO', rank = 'REMOVIDO'
          WHERE user_id = $1`,
        [request.user_id]);
      await c.query(
        `UPDATE messages SET deleted_at = COALESCE(deleted_at, now()), deleted_by = $2
          WHERE author_id = $1`,
        [request.user_id, req.user.id]);
      await c.query(
        `UPDATE private_messages SET deleted_at = COALESCE(deleted_at, now()), deleted_by = $2
          WHERE author_id = $1`,
        [request.user_id, req.user.id]);
      await c.query(
        `UPDATE announcements SET title = 'Publicação removida',
                body = 'Conteúdo removido após exclusão da conta.' WHERE author_id = $1`,
        [request.user_id]);
      await c.query('DELETE FROM reactions WHERE user_id = $1', [request.user_id]);
      await c.query('DELETE FROM user_blocks WHERE blocker_id = $1 OR blocked_id = $1', [request.user_id]);
      await c.query('DELETE FROM notifications WHERE user_id = $1', [request.user_id]);
      await c.query('DELETE FROM notification_preferences WHERE user_id = $1', [request.user_id]);
      await c.query('DELETE FROM group_members WHERE user_id = $1', [request.user_id]);
      await c.query(
        `UPDATE email_verification_tokens SET consumed_at = COALESCE(consumed_at, now()), email = NULL, email_lookup_hash = NULL
          WHERE user_id = $1`,
        [request.user_id]);
      await c.query('UPDATE password_reset_tokens SET consumed_at = now() WHERE user_id = $1 AND consumed_at IS NULL', [request.user_id]);
    }
    await audit(c, {
      actor: req.user.id,
      action: `ACCOUNT_DELETION_${status}`,
      targetType: 'user',
      targetId: request.user_id,
      meta: { requestId: id, reason: b.reason ?? null },
      ip: req.ip,
    });
    return { status, userId: request.user_id, sessionIds };
  });
  for (const sessionId of result.sessionIds) events.emit('session.revoked', sessionId);
  if (b.action === 'APPROVE') events.emit('user.revoked', result.userId);
  res.json({ status: result.status });
});

export default r;
