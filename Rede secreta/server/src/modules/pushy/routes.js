import { Router } from 'express';
import { z } from 'zod';
import { query } from '../../db.js';
import { requireApproved } from '../../middleware/auth.js';
import config from '../../config.js';
import { HttpError } from '../../utils/errors.js';
import { PushyApiError, verifyPushyDeviceToken } from '../../utils/pushy.js';

const r = Router();
const Device = z.object({
  token: z.string().regex(/^[A-Za-z0-9_-]{16,256}$/),
  device_name: z.string().trim().min(1).max(100).optional(),
}).strict();
const uuid = z.string().uuid();

r.get('/config', (_req, res) => {
  if (!config.pushyConfigured) throw new HttpError(503, 'As notificações push não estão configuradas');
  res.set('Cache-Control', 'no-store').json({ app_id: config.pushyAppId });
});

r.use(requireApproved);

r.get('/devices', async (req, res) => {
  const { rows } = await query(
    `SELECT device.id, device.device_name, device.platform, device.created_at, device.updated_at,
            device.session_id = $2 AS current
       FROM push_devices device
       JOIN user_sessions session ON session.id = device.session_id
      WHERE device.user_id = $1 AND device.revoked_at IS NULL
        AND session.revoked_at IS NULL AND session.expires_at > now()
      ORDER BY device.updated_at DESC`,
    [req.user.id, req.session.id],
  );
  res.set('Cache-Control', 'no-store').json({ devices: rows });
});

r.post('/devices', async (req, res) => {
  if (!config.pushyConfigured) throw new HttpError(503, 'As notificações push não estão configuradas');
  const body = Device.parse(req.body ?? {});
  try {
    await verifyPushyDeviceToken(body.token);
  } catch (error) {
    if (error instanceof PushyApiError && error.status === 400) {
      throw new HttpError(422, 'O token Pushy é inválido ou pertence a outra aplicação');
    }
    throw new HttpError(503, 'Não foi possível validar o dispositivo Pushy. Tente novamente.');
  }

  const { rows: [device] } = await query(
    `INSERT INTO push_devices(user_id, session_id, device_token, platform, device_name)
     VALUES($1, $2, $3, 'android', $4)
     ON CONFLICT (device_token)
     DO UPDATE SET user_id = EXCLUDED.user_id, session_id = EXCLUDED.session_id,
                   device_name = EXCLUDED.device_name, platform = 'android',
                   updated_at = now(), revoked_at = NULL
     RETURNING id, device_name, platform, created_at, updated_at`,
    [req.user.id, req.session.id, body.token, body.device_name ?? 'Android'],
  );
  res.status(200).json({ device });
});

r.delete('/devices/:id', async (req, res) => {
  const id = uuid.parse(req.params.id);
  const { rowCount } = await query(
    `UPDATE push_devices SET revoked_at = now(), updated_at = now()
      WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL`,
    [id, req.user.id],
  );
  if (!rowCount) throw new HttpError(404, 'Dispositivo não encontrado');
  res.json({ revoked: true });
});

export default r;
