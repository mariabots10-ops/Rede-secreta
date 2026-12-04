import { Router } from 'express';
import { z } from 'zod';
import { tx } from '../../db.js';
import { audit } from '../../utils/audit.js';
import { HttpError } from '../../utils/errors.js';
import { requireAuth } from '../../middleware/auth.js';

const r = Router();

// O candidato responde a um pedido de esclarecimento; a candidatura volta à fila.
r.post('/me/respond', requireAuth, async (req, res) => {
  const { message } = z.object({ message: z.string().trim().min(3).max(1000) }).parse(req.body ?? {});
  await tx(async (c) => {
    const { rows: [a] } = await c.query(
      "UPDATE applications SET status = 'PENDING', updated_at = now() WHERE user_id = $1 AND status = 'NEEDS_CLARIFICATION' RETURNING id", [req.user.id]);
    if (!a) throw new HttpError(409, 'Não há nenhum esclarecimento pedido');
    await c.query("INSERT INTO identity_reviews(application_id, reviewer_id, action, reason) VALUES($1,$2,'CLARIFICATION_RESPONSE',$3)", [a.id, req.user.id, message]);
    await audit(c, { actor: req.user.id, action: 'APPLICATION_CLARIFICATION_RESPONSE', targetType: 'application', targetId: a.id, ip: req.ip });
  });
  res.json({ status: 'PENDING' });
});

export default r;
