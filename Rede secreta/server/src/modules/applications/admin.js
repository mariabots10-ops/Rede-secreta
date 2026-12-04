import { Router } from 'express';
import { z } from 'zod';
import { query, tx } from '../../db.js';
import { audit } from '../../utils/audit.js';
import { HttpError } from '../../utils/errors.js';
import { requirePermission } from '../../middleware/auth.js';
import { events } from '../../utils/events.js';
import { decryptProfileData } from '../../utils/profile-data.js';

const r = Router();
r.use(requirePermission('review_applications'));

const STATUSES = ['PENDING', 'UNDER_REVIEW', 'NEEDS_CLARIFICATION', 'APPROVED', 'REJECTED', 'SUSPENDED'];

// Máquina de estados. Aprovar exige passar por UNDER_REVIEW.
const FLOW = {
  START_REVIEW: { from: ['PENDING'], to: 'UNDER_REVIEW', reason: false },
  REQUEST_CLARIFICATION: { from: ['UNDER_REVIEW'], to: 'NEEDS_CLARIFICATION', reason: true },
  APPROVE: { from: ['UNDER_REVIEW'], to: 'APPROVED', reason: true, user: 'ACTIVE' },
  REJECT: { from: ['PENDING', 'UNDER_REVIEW', 'NEEDS_CLARIFICATION'], to: 'REJECTED', reason: true },
  SUSPEND: { from: ['APPROVED'], to: 'SUSPENDED', reason: true, user: 'SUSPENDED' },
  REINSTATE: { from: ['SUSPENDED'], to: 'APPROVED', reason: true, user: 'ACTIVE' },
};

const Review = z.object({ action: z.enum(Object.keys(FLOW)), reason: z.string().trim().min(3).max(500).optional() });

r.get('/', async (req, res) => {
  const q = z.object({ status: z.enum(STATUSES).optional(), limit: z.coerce.number().int().min(1).max(100).default(50) }).parse(req.query);
  const { rows } = await query(
    `SELECT a.id, a.status, a.full_name, a.branch, a.rank, a.created_at, a.updated_at, u.username
       FROM applications a JOIN users u ON u.id = a.user_id
       WHERE u.deleted_at IS NULL AND ($1::text IS NULL OR a.status = $1)
       ORDER BY a.created_at ASC LIMIT $2`, [q.status ?? null, q.limit]);
  res.json({ applications: rows });
});

r.get('/:id', async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const { rows: [a] } = await query(
    `SELECT a.*, u.username FROM applications a JOIN users u ON u.id = a.user_id WHERE a.id = $1 AND u.deleted_at IS NULL`, [id]);
  if (!a) throw new HttpError(404, 'Candidatura não encontrada');
  const application = { ...a, phone_e164: decryptProfileData(a.phone_e164_enc) ?? a.phone_e164 };
  delete application.phone_e164_enc;
  delete application.phone_lookup_hash;
  const { rows: history } = await query(
    `SELECT h.id, h.action, h.reason, h.created_at, u.username AS by
       FROM identity_reviews h JOIN users u ON u.id = h.reviewer_id WHERE h.application_id = $1 ORDER BY h.id`, [id]);
  await audit(null, { actor: req.user.id, action: 'APPLICATION_VIEWED', targetType: 'application', targetId: id, ip: req.ip });
  res.set('Cache-Control', 'no-store');
  res.json({ application, history });
});

r.post('/:id/review', async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const b = Review.parse(req.body ?? {});
  const f = FLOW[b.action];
  if (f.reason && !b.reason) throw new HttpError(400, 'O motivo administrativo é obrigatório nesta decisão');
  const result = await tx(async (c) => {
    const { rows: [a] } = await c.query('SELECT user_id, status FROM applications WHERE id = $1 FOR UPDATE', [id]);
    if (!a) throw new HttpError(404, 'Candidatura não encontrada');
    if (a.user_id === req.user.id) throw new HttpError(403, 'Não pode rever a sua própria candidatura');
    if (!f.from.includes(a.status)) throw new HttpError(409, `Ação ${b.action} não é possível no estado ${a.status}`, { current: a.status });
    await c.query(
      `UPDATE applications SET status = $2, decision_reason = COALESCE($3, decision_reason), decided_by = $4, decided_at = now(), updated_at = now() WHERE id = $1`,
      [id, f.to, b.reason ?? null, req.user.id]);
    if (f.user) await c.query('UPDATE users SET status = $2, updated_at = now() WHERE id = $1', [a.user_id, f.user]);
    await c.query('INSERT INTO identity_reviews(application_id, reviewer_id, action, reason) VALUES($1,$2,$3,$4)', [id, req.user.id, b.action, b.reason ?? null]);
    await audit(c, { actor: req.user.id, action: `APPLICATION_${b.action}`, targetType: 'application', targetId: id, meta: { from: a.status, to: f.to }, ip: req.ip });
    return { from: a.status, to: f.to, userId: a.user_id };
  });
  if (f.user === 'SUSPENDED') events.emit('user.revoked', result.userId);
  res.json({ status: result.to, previous: result.from });
});

export default r;
