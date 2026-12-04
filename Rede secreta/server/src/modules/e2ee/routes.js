import { Router } from 'express';
import { z } from 'zod';
import { query, tx } from '../../db.js';
import { canonicalJson, deviceSigningPayload, backupSigningPayload, legacyBackupRemovalPayload } from '../../e2ee/protocol.js';
import { verifySignature } from '../../e2ee/verification.js';
import { requireApproved } from '../../middleware/auth.js';
import { enableReadyChats } from '../../e2ee/auto-enable.js';
import { HttpError } from '../../utils/errors.js';

const r = Router();
r.use(requireApproved);

const uuid = z.string().uuid();
const publicJwk = z.object({
  kty: z.literal('EC'),
  crv: z.literal('P-256'),
  x: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  y: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  ext: z.boolean().optional(),
  key_ops: z.array(z.string()).optional(),
}).strict();
const signature = z.string().regex(/^[A-Za-z0-9_-]{86}$/);
const backupSchema = z.object({
  version: z.literal(1),
  salt: z.string().regex(/^[A-Za-z0-9_-]{22}$/),
  iv: z.string().regex(/^[A-Za-z0-9_-]{16}$/),
  ciphertext: z.string().min(24).max(100_000),
}).strict();

r.get('/me', async (req, res) => {
  const { rows: [identity] } = await query(
    `SELECT signing_public_jwk, recovery_backup, recovery_backup_signature,
            recovery_backup_v2, recovery_backup_v2_signature
       FROM e2ee_identities WHERE user_id = $1`,
    [req.user.id],
  );
  const { rows: devices } = await query(
    `SELECT device_id, encryption_public_jwk, signing_public_jwk, signature, created_at, revoked_at
       FROM e2ee_devices WHERE user_id = $1
      ORDER BY created_at, device_id`,
    [req.user.id],
  );
  res.set('Cache-Control', 'no-store');
  res.json({ identity: identity ?? null, devices });
});

r.post('/devices', async (req, res) => {
  const body = z.object({
    device_id: uuid,
    signing_public_jwk: publicJwk,
    device_signing_public_jwk: publicJwk,
    encryption_public_jwk: publicJwk,
    signature,
  }).strict().parse(req.body ?? {});
  const payload = deviceSigningPayload({
    userId: req.user.id,
    deviceId: body.device_id,
    encryptionPublicJwk: body.encryption_public_jwk,
    signingPublicJwk: body.device_signing_public_jwk,
  });
  if (!verifySignature(body.signing_public_jwk, payload, body.signature)) {
    throw new HttpError(400, 'A assinatura do dispositivo é inválida');
  }

  const created = await tx(async (c) => {
    await c.query(
      'INSERT INTO e2ee_identities(user_id, signing_public_jwk) VALUES($1, $2) ON CONFLICT (user_id) DO NOTHING',
      [req.user.id, body.signing_public_jwk],
    );
    const { rows: [identity] } = await c.query(
      'SELECT signing_public_jwk FROM e2ee_identities WHERE user_id = $1 FOR UPDATE',
      [req.user.id],
    );
    if (canonicalJson(identity.signing_public_jwk) !== canonicalJson(body.signing_public_jwk)) {
      throw new HttpError(409, 'A chave de identidade já foi definida e não pode ser substituída');
    }

    const { rows: [existing] } = await c.query(
      'SELECT user_id, encryption_public_jwk, signing_public_jwk, signature, revoked_at FROM e2ee_devices WHERE device_id = $1 FOR UPDATE',
      [body.device_id],
    );
    if (existing) {
      if (existing.user_id !== req.user.id || existing.revoked_at
        || canonicalJson(existing.encryption_public_jwk) !== canonicalJson(body.encryption_public_jwk)) {
        throw new HttpError(409, 'Este dispositivo já está registado');
      }
      if (!existing.signing_public_jwk) {
        await c.query(
          'UPDATE e2ee_devices SET signing_public_jwk = $2, signature = $3 WHERE device_id = $1',
          [body.device_id, body.device_signing_public_jwk, body.signature],
        );
        return true;
      }
      if (canonicalJson(existing.signing_public_jwk) !== canonicalJson(body.device_signing_public_jwk)
        || existing.signature !== body.signature) throw new HttpError(409, 'Este dispositivo já está registado');
      return false;
    }

    const { rows: [count] } = await c.query(
      'SELECT count(*)::int AS count FROM e2ee_devices WHERE user_id = $1 AND revoked_at IS NULL',
      [req.user.id],
    );
    if (count.count >= 10) throw new HttpError(409, 'A conta atingiu o limite de 10 dispositivos E2EE ativos');
    await c.query(
      `INSERT INTO e2ee_devices(device_id, user_id, encryption_public_jwk, signing_public_jwk, signature)
       VALUES($1, $2, $3, $4, $5)`,
      [body.device_id, req.user.id, body.encryption_public_jwk, body.device_signing_public_jwk, body.signature],
    );
    return true;
  });
  await enableReadyChats({ userId: req.user.id });
  res.status(created ? 201 : 200).json({ device_id: body.device_id, created });
});

r.delete('/devices/:deviceId', async (req, res) => {
  const deviceId = uuid.parse(req.params.deviceId);
  const { rowCount } = await query(
    'UPDATE e2ee_devices SET revoked_at = COALESCE(revoked_at, now()) WHERE device_id = $1 AND user_id = $2 AND revoked_at IS NULL',
    [deviceId, req.user.id],
  );
  if (!rowCount) throw new HttpError(404, 'Dispositivo não encontrado ou já revogado');
  res.json({ revoked: true, device_id: deviceId });
});

r.put('/backup', async (req, res) => {
  const body = z.object({ backup: backupSchema, signature }).strict().parse(req.body ?? {});
  const { rows: [identity] } = await query(
    'SELECT signing_public_jwk FROM e2ee_identities WHERE user_id = $1',
    [req.user.id],
  );
  if (!identity) throw new HttpError(409, 'Registe primeiro um dispositivo E2EE');
  const payload = backupSigningPayload(req.user.id, body.backup);
  if (!verifySignature(identity.signing_public_jwk, payload, body.signature)) {
    throw new HttpError(400, 'A assinatura da cópia de recuperação é inválida');
  }
  await query(
    `UPDATE e2ee_identities
        SET recovery_backup = $2, recovery_backup_signature = $3, updated_at = now()
      WHERE user_id = $1`,
    [req.user.id, body.backup, body.signature],
  );
  res.json({ saved: true });
});

// Cópia de recuperação v2: cifrada no cliente com uma chave aleatória que o servidor nunca conhece.
// Enquanto a cópia antiga (derivada da senha) existir, a v2 pode ser reemitida; depois de a antiga ser
// removida, a v2 deixa de poder ser substituída em silêncio.
r.put('/backup-v2', async (req, res) => {
  const body = z.object({ backup: backupSchema, signature }).strict().parse(req.body ?? {});
  const { rows: [identity] } = await query(
    'SELECT signing_public_jwk, recovery_backup IS NOT NULL AS has_legacy, recovery_backup_v2 IS NOT NULL AS has_v2 FROM e2ee_identities WHERE user_id = $1',
    [req.user.id],
  );
  if (!identity) throw new HttpError(409, 'Registe primeiro um dispositivo E2EE');
  if (identity.has_v2 && !identity.has_legacy) {
    throw new HttpError(409, 'A cópia de recuperação com chave própria já está definida e não é substituída');
  }
  if (!verifySignature(identity.signing_public_jwk, backupSigningPayload(req.user.id, body.backup), body.signature)) {
    throw new HttpError(400, 'A assinatura da cópia de recuperação é inválida');
  }
  await query(
    `UPDATE e2ee_identities
        SET recovery_backup_v2 = $2, recovery_backup_v2_signature = $3, updated_at = now()
      WHERE user_id = $1`,
    [req.user.id, body.backup, body.signature],
  );
  res.json({ saved: true });
});

// Remove a cópia antiga (derivada da senha). Exige que a v2 exista e um pedido assinado pela identidade.
r.post('/backup-legacy/remove', async (req, res) => {
  const body = z.object({ signature }).strict().parse(req.body ?? {});
  const { rows: [identity] } = await query(
    'SELECT signing_public_jwk, recovery_backup_v2 IS NOT NULL AS has_v2 FROM e2ee_identities WHERE user_id = $1',
    [req.user.id],
  );
  if (!identity?.has_v2) throw new HttpError(409, 'Defina primeiro a cópia de recuperação com chave própria');
  if (!verifySignature(identity.signing_public_jwk, legacyBackupRemovalPayload(req.user.id), body.signature)) {
    throw new HttpError(400, 'A assinatura do pedido é inválida');
  }
  await query(
    `UPDATE e2ee_identities
        SET recovery_backup = NULL, recovery_backup_signature = NULL, updated_at = now()
      WHERE user_id = $1`,
    [req.user.id],
  );
  res.json({ removed: true });
});

export default r;
