import { Router } from 'express';
import { z } from 'zod';
import { query } from '../../db.js';
import { requireApproved } from '../../middleware/auth.js';

const r = Router();
r.use(requireApproved);

const NotificationKinds = ['invite', 'application', 'message', 'reaction', 'private_message', 'group', 'system'];
const Preferences = z.object({ muted_kinds: z.array(z.enum(NotificationKinds)).max(20).optional() });

r.get('/', async (req, res) => {
  const { rows: prefRows } = await query('SELECT muted_kinds FROM notification_preferences WHERE user_id = $1', [req.user.id]);
  const mutedKinds = prefRows[0]?.muted_kinds ?? [];
  const { rows } = await query(
    `SELECT id, kind, title, body, meta, read_at, created_at
       FROM notifications
      WHERE user_id = $1
      ORDER BY created_at DESC
      LIMIT 50`,
    [req.user.id],
  );
  res.json({ notifications: rows, preferences: { muted_kinds: mutedKinds } });
});

r.patch('/preferences', async (req, res) => {
  const b = Preferences.parse(req.body ?? {});
  const mutedKinds = b.muted_kinds ?? [];
  await query(
    `INSERT INTO notification_preferences(user_id, muted_kinds)
       VALUES($1, $2)
       ON CONFLICT (user_id)
       DO UPDATE SET muted_kinds = EXCLUDED.muted_kinds, updated_at = now()`,
    [req.user.id, mutedKinds],
  );
  res.json({ preferences: { muted_kinds: mutedKinds } });
});

r.post('/:id/read', async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  await query('UPDATE notifications SET read_at = now() WHERE id = $1 AND user_id = $2', [id, req.user.id]);
  res.json({ ok: true });
});

export default r;
