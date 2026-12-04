import { Router } from 'express';
import { z } from 'zod';
import config from '../../config.js';
import { query, tx } from '../../db.js';
import { sha256, newInviteCode, normalizeCode } from '../../utils/crypto.js';
import { audit } from '../../utils/audit.js';
import { HttpError } from '../../utils/errors.js';
import { requirePermission } from '../../middleware/auth.js';
import { sendInviteSms } from '../../services/sms.js';
import { decryptProfileData, encryptProfileData, profileLookupHash } from '../../utils/profile-data.js';

const r = Router();
r.use(requirePermission('manage_invites'));

const phone = z.string().transform((s) => s.replace(/[\s()-]/g, '')).pipe(z.string().regex(/^\+[1-9]\d{7,14}$/));
const Create = z.object({
  kind: z.enum(['CODE', 'PHONE']),
  ttl_hours: z.number().int().min(1).max(720).default(config.inviteTtlHours),
  max_uses: z.number().int().min(1).max(100).default(1),
  recipient_label: z.string().trim().max(80).optional(),
  phone: phone.optional(),
}).refine((d) => d.kind !== 'PHONE' || d.phone, { message: 'Número de telefone obrigatório', path: ['phone'] });

r.post('/', async (req, res) => {
  const b = Create.parse(req.body ?? {});
  const code = newInviteCode();
  const phoneEncrypted = encryptProfileData(b.kind === 'PHONE' ? b.phone : null);
  const phoneLookupHash = profileLookupHash('phone', b.kind === 'PHONE' ? b.phone : null);
  const { rows: [inv] } = await tx(async (c) => {
    const out = await c.query(
      `INSERT INTO invitations(kind, token_hash, recipient_label, phone_e164, phone_e164_enc, phone_lookup_hash, expires_at, created_by, max_uses, uses_count)
       VALUES($1,$2,$3,NULL,$4,$5,now() + make_interval(hours => $6::int),$7,$8,0) RETURNING id, expires_at, max_uses, uses_count`,
      [b.kind, sha256(normalizeCode(code)), b.recipient_label ?? null, phoneEncrypted, phoneLookupHash, b.ttl_hours, req.user.id, b.max_uses]);
    await audit(c, { actor: req.user.id, action: 'INVITE_CREATED', targetType: 'invitation', targetId: out.rows[0].id, meta: { kind: b.kind }, ip: req.ip });
    return out;
  });
  let delivery = 'NOT_SENT';
  if (b.kind === 'PHONE') {
    try { delivery = await sendInviteSms(b.phone, code); } catch { delivery = 'FAILED'; }
    await query('UPDATE invitations SET delivery_status = $2 WHERE id = $1', [inv.id, delivery]);
  }
  // O código só é mostrado agora; na base de dados fica apenas o hash.
  res.status(201).json({ id: inv.id, code, expires_at: inv.expires_at, max_uses: inv.max_uses, uses_count: inv.uses_count, delivery_status: delivery });
});

r.get('/', async (req, res) => {
  const { rows } = await query(
    `SELECT id, kind, recipient_label, phone_e164_enc, delivery_status, expires_at, created_at, used_at, max_uses, uses_count,
            CASE WHEN status = 'ACTIVE' AND expires_at <= now() THEN 'EXPIRED' ELSE status END AS state
       FROM invitations ORDER BY created_at DESC LIMIT 200`);
  res.set('Cache-Control', 'no-store');
  res.json({ invitations: rows.map(({ phone_e164_enc, ...invitation }) => ({
    ...invitation,
    phone_e164: decryptProfileData(phone_e164_enc),
  })) });
});

r.post('/:id/revoke', async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const { rowCount } = await query(
    "UPDATE invitations SET status = 'REVOKED', revoked_at = now(), revoked_by = $2 WHERE id = $1 AND status = 'ACTIVE'", [id, req.user.id]);
  if (!rowCount) throw new HttpError(404, 'Convite ativo não encontrado');
  await audit(null, { actor: req.user.id, action: 'INVITE_REVOKED', targetType: 'invitation', targetId: id, ip: req.ip });
  res.json({ ok: true });
});

export default r;
