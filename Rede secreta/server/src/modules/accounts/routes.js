import { Router } from 'express';
import { z } from 'zod';
import { query, tx } from '../../db.js';
import { audit } from '../../utils/audit.js';
import { HttpError } from '../../utils/errors.js';
import { requireAuth } from '../../middleware/auth.js';

const r = Router();
r.use(requireAuth);

r.get('/deletion-request', async (req, res) => {
  const { rows: [request] } = await query(
    `SELECT id, status, request_reason, requested_at, decision_reason, handled_at
       FROM account_deletion_requests WHERE user_id = $1 ORDER BY requested_at DESC LIMIT 1`,
    [req.user.id]);
  res.json({ request: request ?? null });
});

r.post('/deletion-request', async (req, res) => {
  const { reason } = z.object({ reason: z.string().trim().min(3).max(500) }).parse(req.body ?? {});
  if (req.user.status === 'SUSPENDED') throw new HttpError(403, 'Conta suspensa não pode iniciar este pedido');
  try {
    const request = await tx(async (c) => {
      const { rows: [created] } = await c.query(
        `INSERT INTO account_deletion_requests(user_id, request_reason)
         VALUES($1,$2) RETURNING id, status, request_reason, requested_at`,
        [req.user.id, reason]);
      await audit(c, { actor: req.user.id, action: 'ACCOUNT_DELETION_REQUESTED', targetType: 'user', targetId: req.user.id, ip: req.ip });
      return created;
    });
    res.status(201).json({ request });
  } catch (error) {
    if (error.code === '23505') throw new HttpError(409, 'Já existe um pedido de exclusão pendente');
    throw error;
  }
});

r.delete('/deletion-request', async (req, res) => {
  const { rowCount } = await tx(async (c) => {
    const { rowCount: updated } = await c.query(
      `UPDATE account_deletion_requests SET status = 'CANCELLED'
        WHERE user_id = $1 AND status = 'PENDING'`,
      [req.user.id]);
    if (updated) await audit(c, { actor: req.user.id, action: 'ACCOUNT_DELETION_CANCELLED', targetType: 'user', targetId: req.user.id, ip: req.ip });
    return { rowCount: updated };
  });
  if (!rowCount) throw new HttpError(404, 'Não existe pedido pendente para cancelar');
  res.json({ cancelled: true });
});

export default r;
