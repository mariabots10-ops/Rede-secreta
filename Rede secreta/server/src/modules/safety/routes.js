import { Router } from 'express';
import { z } from 'zod';
import { query } from '../../db.js';
import { audit } from '../../utils/audit.js';
import { HttpError } from '../../utils/errors.js';
import { requireApproved } from '../../middleware/auth.js';

export const blocks = Router();
export const reports = Router();
blocks.use(requireApproved);
reports.use(requireApproved);

const uid = z.string().uuid();

blocks.get('/', async (req, res) => {
  const { rows } = await query(
    `SELECT b.blocked_id AS id, p.display_name, b.created_at FROM user_blocks b JOIN user_profiles p ON p.user_id = b.blocked_id
      WHERE b.blocker_id = $1 ORDER BY b.created_at DESC`, [req.user.id]);
  res.json({ blocks: rows });
});
blocks.put('/:userId', async (req, res) => {
  const id = uid.parse(req.params.userId);
  if (id === req.user.id) throw new HttpError(400, 'Não pode bloquear-se a si próprio');
  if (!(await query("SELECT 1 FROM users WHERE id = $1 AND status = 'ACTIVE'", [id])).rowCount) throw new HttpError(404, 'Membro não encontrado');
  await query('INSERT INTO user_blocks(blocker_id, blocked_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [req.user.id, id]);
  res.json({ blocked: true });
});
blocks.delete('/:userId', async (req, res) => {
  await query('DELETE FROM user_blocks WHERE blocker_id = $1 AND blocked_id = $2', [req.user.id, uid.parse(req.params.userId)]);
  res.json({ blocked: false });
});

const Report = z.object({
  kind: z.enum(['user', 'community_message', 'private_message']),
  reported_user_id: uid,
  message_id: uid.optional(),
  reason: z.enum(['SPAM', 'ABUSE', 'HARASSMENT', 'CLASSIFIED_INFO', 'OTHER']),
  details: z.string().trim().max(1000).optional(),
}).refine((d) => d.kind === 'user' || d.message_id, { message: 'message_id obrigatório', path: ['message_id'] });

// Denunciar uma mensagem privada é um ato voluntário de quem a recebeu: guardamos só essa mensagem.
reports.post('/', async (req, res) => {
  const b = Report.parse(req.body ?? {});
  if (b.reported_user_id === req.user.id) throw new HttpError(400, 'Não pode denunciar-se a si próprio');
  const { rows: [n] } = await query("SELECT count(*)::int AS n FROM message_reports WHERE reporter_id = $1 AND created_at > now() - interval '1 hour'", [req.user.id]);
  if (n.n >= 10) throw new HttpError(429, 'Limite de denúncias atingido. Tente mais tarde.');
  let snapshot = null;
  if (b.kind === 'community_message') {
    const { rows: [m] } = await query('SELECT body, author_id FROM messages WHERE id = $1 AND deleted_at IS NULL', [b.message_id]);
    if (!m || m.author_id !== b.reported_user_id) throw new HttpError(404, 'Mensagem não encontrada');
    snapshot = m.body;
  } else if (b.kind === 'private_message') {
    const { rows: [m] } = await query(
      `SELECT m.body, m.author_id FROM private_messages m JOIN private_chat_members cm ON cm.chat_id = m.chat_id AND cm.user_id = $2
        WHERE m.id = $1 AND m.deleted_at IS NULL`, [b.message_id, req.user.id]);
    if (!m || m.author_id !== b.reported_user_id) throw new HttpError(404, 'Mensagem não encontrada');
    snapshot = m.body;
  } else if (!(await query("SELECT 1 FROM users WHERE id = $1 AND status = 'ACTIVE'", [b.reported_user_id])).rowCount) {
    throw new HttpError(404, 'Membro não encontrado');
  }
  const { rows: [rep] } = await query(
    `INSERT INTO message_reports(reporter_id, reported_user_id, message_kind, message_id, snapshot, reason, details)
     VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id`, [req.user.id, b.reported_user_id, b.kind, b.message_id ?? null, snapshot, b.reason, b.details ?? null]);
  await audit(null, { actor: req.user.id, action: 'REPORT_CREATED', targetType: 'report', targetId: rep.id, meta: { kind: b.kind, reason: b.reason }, ip: req.ip });
  res.status(201).json({ id: rep.id });
});
